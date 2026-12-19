//! Local AT-SPI primitives shared by both Linux backends. The caller must
//! identify the receiver and recheck it immediately before acting.
use anyhow::{Context, Result, ensure};
use atspi_common::{Role, State, StateSet};
use serde_json::{Value, json};
use std::{env, time::Duration};
use zbus::{
    blocking::{Connection as Bus, Proxy, connection::Builder},
    zvariant::OwnedObjectPath,
};

pub(super) const ACCESS: &str = "org.a11y.atspi.Accessible";
pub(super) const TEXT: &str = "org.a11y.atspi.Text";
pub(super) const EDIT: &str = "org.a11y.atspi.EditableText";
const ROOT: &str = "/org/a11y/atspi/accessible/root";
pub(super) type Ref = (String, OwnedObjectPath);

pub(super) fn bus(timeout: Duration) -> Result<Bus> {
    let address = if let Ok(address) = env::var("AT_SPI_BUS_ADDRESS") {
        address
    } else {
        let session = Builder::session()?.method_timeout(timeout).build()?;
        let proxy = Proxy::new(&session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")?;
        proxy.call::<_, _, String>("GetAddress", &())?
    };
    ensure!(
        address.starts_with("unix:") && !address.contains(';'),
        "Non-local accessibility bus"
    );
    Ok(Builder::address(address.as_str())?
        .method_timeout(timeout)
        .build()?)
}

// Fetch only the requested property (never GetAll). In particular the second
// caret observation before InsertText must not come from a local cache.
pub(super) fn proxy<'a>(bus: &'a Bus, node: &'a Ref, kind: &'static str) -> Result<Proxy<'a>> {
    Ok(zbus::blocking::proxy::Builder::new(bus)
        .destination(node.0.as_str())?
        .path(node.1.as_str())?
        .interface(kind)?
        .cache_properties(zbus::proxy::CacheProperties::No)
        .build()?)
}

pub(super) fn applications(bus: &Bus) -> Result<Vec<Ref>> {
    // The registry root need not implement the Accessible properties.
    let registry = Proxy::new(bus, "org.a11y.atspi.Registry", ROOT, ACCESS)?;
    let apps: Vec<Ref> = registry
        .call("GetChildren", &())
        .context("Cannot list AT-SPI applications")?;
    ensure!(apps.len() <= 256, "Too many accessible applications");
    Ok(apps)
}

pub(super) fn children(node: &Proxy, limit: usize, limit_error: &'static str) -> Result<Vec<Ref>> {
    let count = node.get_property::<i32>("ChildCount")?;
    ensure!((0..=limit as i32).contains(&count), limit_error);
    if count == 0 {
        return Ok(vec![]);
    }
    let items: Vec<Ref> = node.call("GetChildren", &())?;
    ensure!(items.len() == count as usize, "AT-SPI tree changed");
    Ok(items)
}

pub(super) fn state(node: &Proxy) -> Result<StateSet> {
    Ok(node.call("GetState", &())?)
}

pub(super) fn role(node: &Proxy) -> Result<Role> {
    Ok(Role::try_from(node.call::<_, _, u32>("GetRole", &())?)?)
}

pub(super) fn top_level(role: Role) -> bool {
    matches!(role, Role::Frame | Role::Dialog | Role::Window)
}

pub(super) fn protected(role: Role) -> bool {
    matches!(role, Role::PasswordText | Role::Invalid | Role::Unknown)
}

pub(super) fn writable(role: Role, state: StateSet) -> bool {
    matches!(
        role,
        Role::Entry | Role::Text | Role::ComboBox | Role::SpinButton
    ) && state.contains(State::Focused)
        && state.contains(State::Editable)
        && state.contains(State::Enabled)
        && !state.contains(State::ReadOnly)
        && !state.contains(State::Defunct)
}

pub(super) fn native_insert(bus: &Bus, field: &Ref) -> Result<bool> {
    Ok(proxy(bus, field, ACCESS)?
        .call::<_, _, Vec<String>>("GetInterfaces", &())
        .is_ok_and(|v| v.iter().any(|i| i == EDIT))
        && proxy(bus, field, TEXT)?
            .call::<_, _, i32>("GetNSelections", &())
            .ok()
            == Some(0))
}

pub(super) fn insert_at_caret(
    field: Proxy,
    edit: Proxy,
    text: &str,
    verify: bool,
    check: impl Fn() -> Result<()>,
) -> Result<Value> {
    let pos: i32 = field.get_property("CaretOffset")?;
    let end = pos
        .checked_add(text.chars().count() as i32)
        .context("Invalid caret offset")?;
    ensure!(
        pos >= 0 && field.call::<_, _, i32>("GetNSelections", &())? == 0,
        "Native AT-SPI insertion needs a collapsed selection"
    );
    ensure!(
        field.get_property::<i32>("CaretOffset")? == pos
            && field.call::<_, _, i32>("GetNSelections", &())? == 0,
        "Selection changed. Observe again."
    );
    check()?;
    // ATK InsertText consumes UTF-8 bytes. Text offsets and GetText
    // ranges, in contrast, are in Unicode characters.
    ensure!(
        edit.call::<_, _, bool>("InsertText", &(pos, text, text.len() as i32))
            .unwrap_or(false),
        "Insertion not confirmed. Observe before retrying."
    );
    if verify {
        check().context("Insertion sent; focus changed. Observe before retrying.")?;
        ensure!(
            field
                .call::<_, _, String>("GetText", &(pos, end))
                .is_ok_and(|v| v == text),
            "Text sent but verification failed. Observe before retrying."
        );
    }
    Ok(json!({"sent":true,"typeMethod":"insertText","verified":verify}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writable_requires_known_focused_editable_and_enabled_text() {
        let valid = StateSet::new(State::Editable | State::Focused | State::Enabled);
        assert!(writable(Role::Entry, valid));
        for role in [Role::PasswordText, Role::Unknown, Role::Invalid] {
            assert!(protected(role));
            assert!(!writable(role, valid));
        }
        for forbidden in [State::ReadOnly, State::Defunct] {
            let mut state = valid;
            state.insert(forbidden);
            assert!(!writable(Role::Text, state));
        }
        for required in [State::Editable, State::Focused, State::Enabled] {
            let mut state = valid;
            state.remove(required);
            assert!(!writable(Role::Text, state));
        }
    }
}

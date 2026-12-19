//! A control reference is always scoped to a verified application and top
//! level. Only X11 can additionally check the center in screen coordinates.
use super::{ACCESS, COMPONENT, Ref, children, protected, proxy, role, state};
use crate::controls::{Item, Operation, Provider, Selector, Toggle, Tree, center};
use crate::protocol::{Action, Rect, Request};
use anyhow::{Context, Result, ensure};
use atspi_common::{Role, State, StateSet};
use serde_json::{Value, json};
use std::{cell::Cell, rc::Rc};
use zbus::blocking::{Connection as Bus, Proxy};

const ACTION: &str = "org.a11y.atspi.Action";

pub fn extent(p: Proxy) -> Result<Rect> {
    let (x, y, width, height): (i32, i32, i32, i32) = p.call("GetExtents", &(0u32,))?;
    ensure!(width > 0 && height > 0, "No accessible bounds");
    Ok(Rect {
        x: x.try_into()?,
        y: y.try_into()?,
        width: width.try_into()?,
        height: height.try_into()?,
    })
}

#[derive(Clone)]
pub struct Node {
    siblings: Rc<Vec<Ref>>,
    index: usize,
}
impl Node {
    fn id(&self) -> &Ref {
        &self.siblings[self.index]
    }
    fn first(items: Vec<Ref>) -> Option<Self> {
        (!items.is_empty()).then(|| Self {
            siblings: Rc::new(items),
            index: 0,
        })
    }
}

pub struct Binding<'a> {
    pub bus: &'a Bus,
    pub root: &'a Ref,
    pub window: &'a str,
    pub pid: i32,
    pub screen_bounds: Option<Rect>,
    pub input: bool,
    pub virtualized: Cell<bool>,
    pub check_live: &'a dyn Fn() -> Result<()>,
}

fn checkable(role: Role, state: StateSet) -> bool {
    state.contains(State::Checkable)
        || matches!(
            role,
            Role::CheckBox | Role::ToggleButton | Role::RadioButton
        )
}

fn operation(name: &str, role: Role, state: StateSet) -> Option<Operation> {
    Some(match name.to_ascii_lowercase().as_str() {
        "click" | "press" | "activate" if checkable(role, state) => Operation::Toggle,
        "click" | "press" | "activate" => Operation::Invoke,
        "toggle" => Operation::Toggle,
        "select" if state.contains(State::Selectable) => Operation::Select,
        "expand" if !state.contains(State::Expanded) => Operation::Expand,
        "collapse" if state.contains(State::Expanded) => Operation::Collapse,
        "expand or collapse" if state.contains(State::Expandable) => {
            if state.contains(State::Expanded) {
                Operation::Collapse
            } else {
                Operation::Expand
            }
        }
        _ => return None,
    })
}

impl Binding<'_> {
    fn proxy<'a>(&'a self, n: &'a Node, interface: &'static str) -> Result<Proxy<'a>> {
        ensure!(n.id().0 == self.root.0, "Foreign AT-SPI child");
        proxy(self.bus, n.id(), interface)
    }

    fn actions(&self, n: &Node, role: Role, state: StateSet) -> Result<Vec<(Operation, i32)>> {
        let p = self.proxy(n, ACTION)?;
        let actions: Vec<(String, String, String)> = p.call("GetActions", &())?;
        let mut ops = vec![];
        for (i, _) in actions.iter().take(32).enumerate() {
            self.live()?;
            // GetActions labels can be localized. Only use the untranslated
            // identifier and the index observed in the same snapshot.
            let name: String = p.call("GetName", &(i as i32,))?;
            if let Some(op) = operation(&name, role, state)
                && !ops.iter().any(|(kind, _)| *kind == op)
            {
                ops.push((op, i as i32));
            }
        }
        Ok(ops)
    }

    fn snapshot(
        &self,
        n: &Node,
        depth: u8,
        wanted: Option<Operation>,
    ) -> Result<(Item, Option<i32>)> {
        let acc = self.proxy(n, ACCESS)?;
        let role = role(&acc)?;
        ensure!(!protected(role), "Protected AT-SPI control");
        let state = state(&acc)?;
        if state.contains(State::ManagesDescendants) {
            self.virtualized.set(true);
        }
        let interfaces: Vec<String> = acc.call("GetInterfaces", &())?;
        let supports = |kind: &str| interfaces.iter().any(|v| v == kind);
        let mut item = Item {
            depth,
            role: format!("{role:?}"),
            name: acc.get_property("Name")?,
            automation_id: acc.get_property("AccessibleId").unwrap_or_default(),
            enabled: state.contains(State::Enabled) && !state.contains(State::Defunct),
            focused: state.contains(State::Focused),
            focusable: state.contains(State::Focusable),
            ..Item::default()
        };
        let showing = state.contains(State::Showing);
        if self.screen_bounds.is_some() && showing && supports(COMPONENT) {
            item.bounds = extent(self.proxy(n, COMPONENT)?).ok();
        }
        if state.contains(State::Selectable) {
            item.selected = Some(state.contains(State::Selected));
        }
        if checkable(role, state) {
            item.toggle = Some(if state.contains(State::Indeterminate) {
                Toggle::Indeterminate
            } else if state.contains(State::Checked) || state.contains(State::Pressed) {
                Toggle::On
            } else {
                Toggle::Off
            });
        }
        let mut index = None;
        if self.input && supports(ACTION) && item.enabled && showing {
            let ops = self.actions(n, role, state)?;
            index = ops
                .iter()
                .find(|(op, _)| Some(*op) == wanted)
                .map(|(_, i)| *i);
            item.operations = ops.iter().map(|(op, _)| *op).collect();
            let runtime = format!("{}:{}", self.root.0, n.id().1);
            let class = format!("{:?}{ops:?}", item.bounds);
            if self.screen_bounds.is_some() {
                item.bind_provider("atspi", self.window, self.pid, &runtime, &class);
            } else if state.contains(State::Visible) {
                item.bind_identity("atspi", self.window, self.pid, &runtime, &class);
            }
        }
        Ok((item, index))
    }

    // A toolkit can move an object between windows without changing its
    // object path. Without screen geometry, prove the current parent chain.
    fn check_ancestry(&self, n: &Node) -> Result<()> {
        let mut current = n.id().clone();
        for _ in 0..=24 {
            self.live()?;
            if current == *self.root {
                return Ok(());
            }
            ensure!(current.0 == self.root.0, "Foreign AT-SPI parent");
            let node = proxy(self.bus, &current, ACCESS)?;
            ensure!(!protected(role(&node)?), "Protected AT-SPI ancestor");
            let parent: Ref = node.get_property("Parent")?;
            drop(node);
            current = parent;
        }
        anyhow::bail!("Cannot confirm AT-SPI window membership")
    }

    pub fn element_bounds(&self, w: &crate::protocol::Window, element: &str) -> Result<Rect> {
        ensure!(
            self.screen_bounds == Some(w.bounds),
            "Missing AT-SPI window geometry"
        );
        let root = Node::first(vec![self.root.clone()]).unwrap();
        let (node, bounds) = crate::controls::locate(self, &root, w, element)?;
        self.check_ancestry(&node)?;
        Ok(bounds)
    }

    pub fn controls(
        &self,
        req: &Request,
        recheck_window: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        let root = Node::first(vec![self.root.clone()]).unwrap();
        let Action::Uia { element, operation } = &req.action else {
            let tree = Tree::inspect(self, &root, req.control.as_ref())?;
            recheck_window()?;
            self.live()?;
            return Ok(serde_json::to_value(tree)?);
        };
        ensure!(self.input, "AT-SPI control input not granted");
        let n = Tree::read(self, &root, None, Some(element))?.target()?;
        if self.screen_bounds.is_none() {
            recheck_window()?;
            self.check_ancestry(&n)?;
        }
        self.live()?;
        let (item, index) = self.snapshot(&n, 0, Some(*operation))?;
        let index = index.context("AT-SPI action changed")?;
        if let Some(bounds) = self.screen_bounds {
            let (x, y) = center(item.verify(element, *operation)?)?;
            ensure!(
                crate::plan::contains(&[bounds], x, y),
                "AT-SPI control outside window"
            );
            recheck_window()?;
        } else {
            item.verify_identity(element, *operation)?;
        }
        ensure!(!self.password(&n)?, "Protected AT-SPI control");
        let action = self.proxy(&n, ACTION)?;
        self.live()?;
        ensure!(
            action
                .call::<_, _, bool>("DoAction", &(index,))
                .unwrap_or(false),
            "Action not confirmed. Observe before retrying."
        );
        Ok(json!({"sent":true}))
    }
}

impl Provider for Binding<'_> {
    type Node = Node;
    fn live(&self) -> Result<()> {
        (self.check_live)()
    }
    fn virtualization_possible(&self) -> bool {
        self.virtualized.get()
    }
    fn password(&self, n: &Node) -> Result<bool> {
        Ok(protected(role(&self.proxy(n, ACCESS)?)?))
    }
    fn item(&self, n: &Node, depth: u8, _: Option<&Selector>) -> Result<Option<Item>> {
        Ok(Some(self.snapshot(n, depth, None)?.0))
    }
    fn first_child(&self, n: &Node) -> Result<Option<Node>> {
        ensure!(!self.password(n)?, "Protected node");
        let acc = self.proxy(n, ACCESS)?;
        let items = children(&acc, 4096, "Invalid or oversized AT-SPI subtree")?;
        Ok(Node::first(items))
    }
    fn next_sibling(&self, n: &Node) -> Result<Option<Node>> {
        Ok((n.index + 1 < n.siblings.len()).then(|| Node {
            index: n.index + 1,
            ..n.clone()
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semantic_operations_use_role_and_state_not_localized_labels() {
        let mut s = StateSet::new(State::Enabled | State::Showing);
        assert_eq!(operation("click", Role::Button, s), Some(Operation::Invoke));
        assert_eq!(
            operation("click", Role::CheckBox, s),
            Some(Operation::Toggle)
        );
        assert_eq!(operation("select", Role::ListItem, s), None);
        s.insert(State::Selectable);
        assert_eq!(
            operation("select", Role::ListItem, s),
            Some(Operation::Select)
        );
        assert_eq!(operation("custom", Role::Button, s), None);
    }

    #[test]
    fn a_semantic_reference_cannot_be_used_as_a_geometric_one() {
        let mut item = Item {
            enabled: true,
            role: "Button".into(),
            operations: vec![Operation::Invoke],
            ..Item::default()
        };
        item.bind_provider("atspi", "123", 1, "object", "click");
        assert!(item.element.is_none());
        item.bind_identity("atspi", "wl:one", 1, "object", "click");
        let id = item.element.clone().unwrap();
        assert!(item.bounds.is_none());
        assert!(item.verify_identity(&id, Operation::Invoke).is_ok());
        assert!(item.verify(&id, Operation::Invoke).is_err());
        item.bind_identity("atspi", "wl:two", 1, "object", "click");
        assert!(item.verify_identity(&id, Operation::Invoke).is_err());
        item.enabled = false;
        item.bind_identity("atspi", "wl:one", 1, "object", "click");
        assert!(item.element.is_none());
    }
}

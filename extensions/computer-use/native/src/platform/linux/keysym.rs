//! PI2's `x11` chord field carries keysyms for both Linux backends.
//! Only X11 translates those symbols to keycodes via its active keymap.
use anyhow::{Context, Result, bail, ensure};
use xkeysym::{Keysym, key};

pub(super) fn character(ch: char) -> u32 {
    if ch == '\n' {
        key::Return
    } else {
        Keysym::from_char(ch).raw()
    }
}

pub(super) fn modifier(name: &str) -> Result<u32> {
    Ok(match name {
        "shift" => key::Shift_L,
        "ctrl" => key::Control_L,
        "alt" => key::Alt_L,
        "Super_L" => key::Super_L,
        _ => bail!("Unknown X11 modifier"),
    })
}

pub(super) fn chord(value: &str) -> Result<Vec<u32>> {
    let mut names = value.split('+');
    let last = names.next_back().context("Missing key")?;
    let sym = match last {
        "Return" => key::Return,
        "Escape" => key::Escape,
        "Tab" => key::Tab,
        "space" => key::space,
        "BackSpace" => key::BackSpace,
        "Delete" => key::Delete,
        "Left" => key::Left,
        "Right" => key::Right,
        "Up" => key::Up,
        "Down" => key::Down,
        "Home" => key::Home,
        "End" => key::End,
        "Page_Up" => key::Page_Up,
        "Page_Down" => key::Page_Down,
        "minus" => key::minus,
        "equal" => key::equal,
        "slash" => key::slash,
        "bracketleft" => key::bracketleft,
        "bracketright" => key::bracketright,
        "period" => key::period,
        "comma" => key::comma,
        name if name.len() == 1 && name.as_bytes()[0].is_ascii_alphanumeric() => {
            u32::from(name.as_bytes()[0])
        }
        name if name.starts_with('F') => {
            let n = name[1..].parse::<u32>()?;
            ensure!((1..=12).contains(&n), "Unsupported function key");
            key::F1 + n - 1
        }
        _ => bail!("Unsupported X11 key"),
    };
    let mut symbols = Vec::new();
    for name in names {
        let m = modifier(name)?;
        ensure!(!symbols.contains(&m), "Duplicate modifier");
        symbols.push(m);
    }
    symbols.push(sym);
    Ok(symbols)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_backends_share_modifier_order_and_character_encoding() {
        assert_eq!(
            chord("ctrl+shift+Tab").unwrap(),
            [key::Control_L, key::Shift_L, key::Tab]
        );
        assert_eq!(chord("Super_L+F12").unwrap(), [key::Super_L, key::F12]);
        assert_eq!(character('\n'), key::Return);
        assert_eq!(character('界'), 0x0100_754c);
        for bad in ["ctrl+ctrl+a", "alt+", "F13", "bogus+Tab"] {
            assert!(chord(bad).is_err(), "{bad}");
        }
    }
}

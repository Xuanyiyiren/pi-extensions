use super::*;
use serde_json::json;
use std::cell::Cell;

fn checkbox() -> Item {
    Item {
        role: "ControlType.CheckBox".into(),
        name: "Preview".into(),
        automation_id: "id".into(),
        enabled: true,
        bounds: Some(Rect {
            x: -9,
            y: 1,
            width: 10,
            height: 5,
        }),
        operations: vec![Operation::Toggle],
        toggle: Some(Toggle::Off),
        ..Item::default()
    }
}
fn selector() -> Selector {
    serde_json::from_value(
        json!({"name":"Preview","automationId":"id","role":"ControlType.CheckBox","toggle":"Off"}),
    )
    .unwrap()
}

#[test]
fn reference_matches_powershell_utf16_lengths_empty_fields_and_boolean_strings() {
    // Vectors from the script's DesktopNative.ElementRef([string[]]...).
    let mut item = checkbox();
    item.bind("123", 42, "1.-2.3", "Box");
    let id = "uia:dab153bd381e4f6945f7aa90";
    assert_eq!(
        item.verify(id, Operation::Toggle).unwrap(),
        item.bounds.unwrap()
    );
    assert!(item.verify(id, Operation::Invoke).is_err());
    item.toggle = Some(Toggle::On);
    item.bind("123", 42, "1.-2.3", "Box");
    assert!(item.verify(id, Operation::Toggle).is_err());
    item.toggle = Some(Toggle::Off);
    item.selected = Some(false);
    item.operations = vec![Operation::Invoke, Operation::Toggle, Operation::Select];
    item.bind("123", 42, "1.-2.3", "Box");
    assert_eq!(
        item.element.as_deref(),
        Some("uia:d15a87111c7b2a3e51e61252")
    );
    let mut button = Item {
        role: "ControlType.Button".into(),
        automation_id: String::new(),
        name: "A😀:B".into(),
        toggle: None,
        operations: vec![Operation::Invoke],
        ..checkbox()
    };
    button.bind("123", 42, "1.-2.3", "Button");
    assert_eq!(
        button.element.as_deref(),
        Some("uia:af137ca1a4a188be024d8d89")
    );
}

#[test]
fn missing_state_runtime_visibility_or_permission_never_grants_operations() {
    for mut item in [
        Item {
            enabled: false,
            ..checkbox()
        },
        Item {
            bounds: None,
            ..checkbox()
        },
        Item {
            toggle: None,
            ..checkbox()
        },
        Item {
            operations: vec![Operation::Select],
            ..checkbox()
        },
    ] {
        item.bind("123", 42, "1.2", "Box");
        assert!(item.element.is_none());
        assert!(item.for_display().operations.is_empty());
    }
    let mut item = checkbox();
    item.bind("123", 42, "", "Box");
    assert!(item.element.is_none());
    item.name = "a".repeat(159) + "😀";
    item.automation_id = "b".repeat(161);
    let display = serde_json::to_value(item.for_display()).unwrap();
    assert_eq!(display["name"], "a".repeat(159));
    for key in ["automationId", "operations", "element", "selected"] {
        assert!(display.get(key).is_none());
    }
}

#[test]
fn selectors_match_exact_fields_and_reject_unknown_operations() {
    for bad in [
        json!({"automationId":"x","value":"no"}),
        json!({"name":"n","toggle":"Unknown"}),
    ] {
        assert!(serde_json::from_value::<Selector>(bad).is_err());
    }
    let mut s = selector();
    assert!(s.state(&checkbox()));
    assert!(s.matches("ControlType.CheckBox", "id", "Preview"));
    assert!(!s.matches("ControlType.CheckBox", "id", "preview"));
    assert!(!s.matches("ControlType.CheckBox", "id2", "Preview"));
    s.selected = Some(false);
    assert!(!s.state(&checkbox()));
    s.toggle = None;
    s.selected = None;
    assert!(s.state(&checkbox()));
}

// Node 0 is the root. All remaining nodes are either siblings or a deep chain.
#[derive(Default)]
struct Fixture {
    last: usize,
    deep: bool,
    duplicate_at: Option<usize>,
    password: Option<usize>,
    unknown: bool,
    reads: Cell<usize>,
    stopped: bool,
    virtualized: bool,
}
impl Provider for Fixture {
    type Node = usize;
    fn virtualization_possible(&self) -> bool {
        self.virtualized
    }
    fn live(&self) -> Result<()> {
        ensure!(!self.stopped, "stopped");
        Ok(())
    }
    fn password(&self, n: &usize) -> Result<bool> {
        ensure!(!self.unknown, "unknown");
        Ok(self.password == Some(*n))
    }
    fn item(&self, n: &usize, depth: u8, filter: Option<&Selector>) -> Result<Option<Item>> {
        assert_ne!(self.password, Some(*n));
        self.reads.set(self.reads.get() + 1);
        let mut item = checkbox();
        item.depth = depth;
        if *n == 0 {
            item.bounds = None;
        }
        if *n == 250 || self.duplicate_at == Some(*n) {
            item.name = "Late cell".into();
        }
        if *n == 2 || self.duplicate_at == Some(*n) {
            item.toggle = Some(Toggle::On);
        }
        if filter.is_some_and(|s| !s.matches(&item.role, &item.automation_id, &item.name)) {
            return Ok(None);
        }
        item.bind("123", 42, "1.-2.3", "Box");
        Ok(Some(item))
    }
    fn first_child(&self, n: &usize) -> Result<Option<usize>> {
        assert_ne!(self.password, Some(*n));
        Ok(((*n == 0 || self.deep) && *n < self.last).then_some(n + 1))
    }
    fn next_sibling(&self, n: &usize) -> Result<Option<usize>> {
        Ok((!self.deep && *n < self.last).then_some(n + 1))
    }
}

#[test]
fn find_scans_past_inspection_and_separates_result_limits_from_incomplete_scans() {
    let mut f = Fixture {
        last: 300,
        ..Fixture::default()
    };
    let query: Selector = serde_json::from_value(json!({"name":"Late cell"})).unwrap();
    let result = Tree::inspect(&f, &0, Some(&query)).unwrap();
    assert!(!result.truncated);
    assert_eq!(result.elements.len(), 1);
    let reference = result.elements[0].element.as_deref().unwrap();
    assert_eq!(Tree::resolve(&f, &0, reference).unwrap(), 250);
    let many: Selector = serde_json::from_value(json!({"toggle":"Off"})).unwrap();
    let result = Tree::inspect(&f, &0, Some(&many)).unwrap();
    assert!(result.results_limited && !result.scan_incomplete);
    assert_eq!(result.elements.len(), 20);
    f.last = 1200;
    let result = Tree::inspect(&f, &0, Some(&query)).unwrap();
    assert!(result.scan_incomplete && !result.results_limited);
    assert!(result.elements[0].element.is_none());
}

#[test]
fn targeted_search_reports_exact_node_and_depth_limits() {
    let query: Selector = serde_json::from_value(json!({"name":"Late cell"})).unwrap();
    // Node zero is the root. Exactly reaching either bound is still complete
    // unless there is an actual unvisited child or sibling.
    for (deep, last, complete) in [
        (false, 199, true),
        (false, 200, true),
        (false, 250, true),
        (false, 1023, true),
        (false, 1024, false),
        (true, 15, true),
        (true, 16, true),
        (true, 24, true),
        (true, 25, false),
    ] {
        let f = Fixture {
            deep,
            last,
            ..Fixture::default()
        };
        let found = Tree::inspect(&f, &0, Some(&query)).unwrap();
        assert_eq!(found.scan_incomplete, !complete);
        assert_eq!(found.visited, (last + 1).min(if deep { 25 } else { 1024 }));
        assert_eq!(found.elements.len(), usize::from(last >= 250));
        assert_eq!(found.truncated, !complete);
    }
}

#[test]
fn identity_only_search_keeps_late_duplicates_with_different_states() {
    let query: Selector =
        serde_json::from_value(json!({"name":"Late cell", "toggle":"Off"})).unwrap();
    let mut f = Fixture {
        last: 400,
        ..Fixture::default()
    };
    let identity = serde_json::from_value(json!({"name":"Late cell"})).unwrap();
    assert_eq!(
        Tree::inspect(&f, &0, Some(&identity))
            .unwrap()
            .elements
            .len(),
        1
    );
    f.duplicate_at = Some(400);
    let found = Tree::inspect(&f, &0, Some(&query)).unwrap();
    assert_eq!(found.elements.len(), 1);
    let sample = Tree::inspect(&f, &0, Some(&identity)).unwrap();
    assert!(!sample.scan_incomplete);
    assert_eq!(sample.elements.len(), 2);
    assert_ne!(sample.elements[0].toggle, sample.elements[1].toggle);
}

#[test]
fn coordinate_anchors_require_a_unique_current_control_and_unchanged_bounds() {
    let window: Window = serde_json::from_value(json!({
        "id":"123", "title":"Example", "pid":42, "x":-20, "y":0, "width":40, "height":50
    }))
    .unwrap();
    let id = "uia:dab153bd381e4f6945f7aa90";
    let mut f = Fixture {
        last: 1,
        ..Fixture::default()
    };
    let (node, bounds) = locate(&f, &0, &window, id).unwrap();
    assert_eq!(node, 1);
    assert_eq!(bounds, checkbox().bounds.unwrap());
    let anchor = Anchor {
        element: id.into(),
        bounds,
    };
    let check = |w: &Window, id: &str| locate(&f, &0, w, id).map(|v| v.1);
    anchor.check(Some(&window), check).unwrap();
    assert!(anchor.check(None, check).is_err());
    assert!(
        anchor
            .check(Some(&window), |_, _| Ok(Rect { x: 1, ..bounds }))
            .is_err()
    );
    assert!(locate(&f, &0, &window, "stale").is_err());
    let mut moved = window.clone();
    moved.bounds.x = 40;
    assert!(locate(&f, &0, &moved, id).is_err());
    f.password = Some(1);
    assert!(locate(&f, &0, &window, id).is_err());
    f.password = None;
    f.last = 3;
    assert!(locate(&f, &0, &window, id).is_err());
    f.last = 300;
    let filter = serde_json::from_value(json!({"name":"Late cell"})).unwrap();
    let tree = Tree::inspect(&f, &0, Some(&filter)).unwrap();
    let late = tree.elements[0].element.as_deref().unwrap();
    assert_eq!(locate(&f, &0, &window, late).unwrap().0, 250);
    f.last = 1200;
    assert!(locate(&f, &0, &window, late).is_err());
}

#[test]
fn virtualized_misses_never_confirm_absence_or_disable_visible_references() {
    let mut f = Fixture {
        virtualized: true,
        ..Fixture::default()
    };
    let query: Selector = serde_json::from_value(json!({"name":"Late cell"})).unwrap();
    let missed = Tree::inspect(&f, &0, Some(&query)).unwrap();
    assert!(missed.elements.is_empty() && !missed.results_limited);
    assert!(
        !missed.scan_incomplete,
        "the provider walk itself completed"
    );
    assert_eq!(
        serde_json::to_value(missed).unwrap()["virtualizationPossible"],
        true
    );
    f.last = 250;
    let found = Tree::inspect(&f, &0, Some(&query)).unwrap();
    assert!(!found.truncated);
    let id = found.elements[0].element.as_deref().unwrap();
    assert_eq!(Tree::resolve(&f, &0, id).unwrap(), 250);
    f.virtualized = false;
    f.last = 0;
    let empty = Tree::inspect(&f, &0, Some(&query)).unwrap();
    assert!(!empty.truncated);
    assert!(
        serde_json::to_value(empty)
            .unwrap()
            .get("virtualizationPossible")
            .is_none()
    );
}

#[test]
fn never_read_password_or_unknown_subtrees_and_check_liveness() {
    let mut f = Fixture {
        last: 8,
        deep: true,
        password: Some(1),
        ..Fixture::default()
    };
    let tree = Tree::inspect(&f, &0, None).unwrap();
    assert_eq!(tree.elements.len(), 1);
    assert!(!tree.truncated);
    f.unknown = true;
    let tree = Tree::inspect(&f, &0, Some(&selector())).unwrap();
    assert!(tree.scan_incomplete && tree.truncated && tree.elements.is_empty());
    assert_eq!(f.reads.get(), 1);
    f.stopped = true;
    assert!(Tree::inspect(&f, &0, None).is_err());
}

#[test]
fn incomplete_or_ambiguous_trees_do_not_authorize_actions_or_confirm_absence() {
    let id = "uia:dab153bd381e4f6945f7aa90";
    let mut f = Fixture {
        last: 1,
        ..Fixture::default()
    };
    assert_eq!(Tree::resolve(&f, &0, id).unwrap(), 1);
    f.last = 3;
    assert!(Tree::resolve(&f, &0, id).is_err());
    for (deep, last, cap) in [(true, 16, 16), (false, 200, 200)] {
        let f = Fixture {
            deep,
            last,
            ..Fixture::default()
        };
        let tree = Tree::inspect(&f, &0, None).unwrap();
        assert_eq!(tree.visited, cap);
        assert!(tree.truncated);
        assert!(
            tree.elements
                .iter()
                .all(|v| v.element.is_none() && v.operations.is_empty())
        );
        assert!(tree.scan_incomplete);
        let f = Fixture {
            last: last - 1,
            ..f
        };
        assert!(!Tree::inspect(&f, &0, None).unwrap().truncated);
    }
}

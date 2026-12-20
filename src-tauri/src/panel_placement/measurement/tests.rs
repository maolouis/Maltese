use super::*;
use crate::geometry_authority::{Authority, DogSlot, Intent, Rect};
use crate::panel_placement::{place, GapPolicy, MonitorArea, PanelMetrics, Side};

fn area(key: &str, work: Rect, dpi: u32) -> MonitorArea {
    MonitorArea::new(key, work, dpi).unwrap()
}

fn slot(rect: Rect, monitor: &MonitorArea, epoch: u64) -> DogSlot {
    let mut slot = DogSlot::new(rect, monitor.key.clone(), monitor.dpi, "idle").unwrap();
    slot.epoch = epoch;
    slot
}

fn measurement(
    epoch: u64,
    monitor: &MonitorArea,
    width_dip: f64,
    height_dip: f64,
    insets_dip: [f64; 4],
    preferred: Option<Side>,
) -> PanelMeasurement {
    PanelMeasurement::new(epoch, monitor, width_dip, height_dip, insets_dip, preferred)
}

fn placed(resolution: Result<PanelResolution, PanelResolutionError>) -> ExecutablePlacement {
    match resolution.unwrap() {
        PanelResolution::Placed(placement) => placement,
        other => panic!("expected executable placement, got {other:?}"),
    }
}

fn unavailable(resolution: Result<PanelResolution, PanelResolutionError>) -> UnavailablePlacement {
    match resolution.unwrap() {
        PanelResolution::Unavailable(placement) => placement,
        other => panic!("expected unavailable placement, got {other:?}"),
    }
}

fn edge_gap(placement: &ExecutablePlacement, dog: Rect) -> i64 {
    let content = placement.content_rect();
    match placement.side() {
        Side::Right => i64::from(content.x) - dog.right(),
        Side::Left => i64::from(dog.x) - content.right(),
        Side::Below => i64::from(content.y) - dog.bottom(),
        Side::Above => i64::from(dog.y) - content.bottom(),
    }
}

fn window_from_content(content: Rect, metrics: &PanelMetrics) -> Rect {
    Rect::new(
        content.x - metrics.inset_left as i32,
        content.y - metrics.inset_top as i32,
        metrics.window_width(),
        metrics.window_height(),
    )
}

#[test]
fn all_four_sides_are_executable_at_100_125_150_percent_dpi_with_asymmetric_insets() {
    let work = Rect::new(0, 0, 2200, 1500);
    let dog = Rect::new(500, 400, 128, 120);
    let insets_dip = [1.0, 2.0, 3.0, 0.5];
    let policy = GapPolicy::default();

    for (dpi, expected_width, expected_height, expected_insets, expected_gap) in [
        (96, 220, 160, [1, 2, 3, 1], 6),
        (120, 275, 200, [1, 3, 4, 1], 8),
        (144, 330, 240, [2, 3, 5, 1], 9),
    ] {
        let monitor = area(&format!("DISPLAY1|2200x1500@0,0-dpi{dpi}"), work, dpi);
        let authority = Authority::new(slot(dog, &monitor, 12));
        let expected_metrics = PanelMetrics {
            content_width: expected_width,
            content_height: expected_height,
            inset_left: expected_insets[0],
            inset_top: expected_insets[1],
            inset_right: expected_insets[2],
            inset_bottom: expected_insets[3],
        };
        assert_eq!(policy.gap_px(dpi), Some(expected_gap));
        assert!(policy.is_conformant(expected_gap, dpi));
        let gap_dip = f64::from(expected_gap) * 96.0 / f64::from(dpi);
        assert!((4.0..=8.0).contains(&gap_dip), "dpi={dpi} gap={gap_dip}");

        for preferred in Side::ALL {
            let measurement = measurement(12, &monitor, 220.0, 160.0, insets_dip, Some(preferred));
            let placement = placed(resolve_panel_measurement(
                &authority,
                &monitor,
                &measurement,
            ));
            assert_eq!(placement.epoch, 12);
            assert_eq!(placement.monitor_key, monitor.key);
            assert_eq!(placement.dpi, dpi);
            assert_eq!(placement.dog_rect, dog);
            assert_eq!(placement.metrics, expected_metrics);
            assert_eq!(placement.side(), preferred, "dpi={dpi}");
            assert_eq!(placement.plan.gap_px, expected_gap);
            assert_eq!(placement.plan.chosen.gap_px, expected_gap);
            assert!(placement.scroll.is_none());
            assert!(placement.plan.chosen.fits);
            assert!(!placement.plan.degraded);
            assert!(!placement.plan.chosen.main_clamped);
            assert_eq!(edge_gap(&placement, dog), i64::from(expected_gap));
            assert_eq!(
                placement.window_rect(),
                window_from_content(placement.content_rect(), &expected_metrics)
            );
            assert!(monitor.work.contains(&placement.window_rect()));
            assert!(placement.window_rect().contains(&placement.content_rect()));
            assert_eq!(placement.content_rect().intersection_area(&dog), 0);
            assert!(placement
                .plan
                .candidates
                .iter()
                .all(|candidate| candidate.gap_px == expected_gap && candidate.fits));
        }
    }
}

#[test]
fn negative_coordinate_secondary_and_taskbar_constrained_primary_are_executable() {
    let secondary = area(
        "DISPLAY2|1920x1080@-1920,0",
        Rect::new(-1920, 0, 1920, 1000),
        96,
    );
    let secondary_dog = Rect::new(-620, 440, 110, 110);
    let secondary_authority = Authority::new(slot(secondary_dog, &secondary, 7));
    let secondary_measurement = measurement(
        7,
        &secondary,
        240.0,
        160.0,
        [2.0, 3.0, 4.0, 1.0],
        Some(Side::Left),
    );
    let left = placed(resolve_panel_measurement(
        &secondary_authority,
        &secondary,
        &secondary_measurement,
    ));
    assert_eq!(left.side(), Side::Left);
    assert_eq!(left.content_rect().x, -620 - 6 - 240);
    assert_eq!(left.window_rect().x, left.content_rect().x - 2);
    assert_eq!(edge_gap(&left, secondary_dog), 6);
    assert!(secondary.work.contains(&left.window_rect()));

    // 主屏底部有 40px 任务栏：safe work area 高 1400，且 DPI 为 150%。
    let primary = area("DISPLAY1|2560x1440@0,0", Rect::new(0, 0, 2560, 1400), 144);
    let primary_dog = Rect::new(2390, 1310, 120, 80);
    let primary_authority = Authority::new(slot(primary_dog, &primary, 8));
    let below = measurement(
        8,
        &primary,
        240.0,
        160.0,
        [3.0, 2.0, 5.0, 1.0],
        Some(Side::Below),
    );
    let flipped = placed(resolve_panel_measurement(
        &primary_authority,
        &primary,
        &below,
    ));
    assert_eq!(flipped.side(), Side::Above);
    assert_eq!(flipped.plan.gap_px, 9);
    assert_eq!(edge_gap(&flipped, primary_dog), 9);
    assert_eq!(
        flipped.content_rect().bottom(),
        i64::from(primary_dog.y) - 9
    );
    // 副轴先居中后夹回工作区右边，不碰工作区外沿。
    assert_eq!(flipped.window_rect().right(), primary.work.right());
    assert!(primary.work.contains(&flipped.window_rect()));
    assert!(flipped.scroll.is_none());

    let automatic = measurement(8, &primary, 240.0, 160.0, [3.0, 2.0, 5.0, 1.0], None);
    let automatic = placed(resolve_panel_measurement(
        &primary_authority,
        &primary,
        &automatic,
    ));
    assert_eq!(automatic.side(), Side::Left);
    assert_eq!(edge_gap(&automatic, primary_dog), 9);
    assert!(primary.work.contains(&automatic.window_rect()));
}

#[test]
fn stale_epoch_or_uncommitted_intent_is_rejected_without_mutation() {
    let monitor = area("DISPLAY1|1920x1080@0,0", Rect::new(0, 0, 1920, 1040), 96);
    let authority = Authority::new(slot(Rect::new(500, 400, 110, 110), &monitor, 3));
    let stale = measurement(3, &monitor, 200.0, 150.0, [0.0; 4], Some(Side::Right));

    assert!(authority.mirror(Rect::new(520, 400, 110, 110), &monitor.key, 96));
    let before = authority.snapshot().unwrap();
    assert_eq!(
        resolve_panel_measurement(&authority, &monitor, &stale).unwrap_err(),
        PanelResolutionError::StaleEpoch {
            reported: 3,
            current: 4
        }
    );
    assert_eq!(authority.snapshot().unwrap(), before);
    assert_eq!(authority.stats().unwrap().rejected, 0);

    let ticket = authority.begin(Intent::Drag).unwrap();
    assert_eq!(ticket, 5);
    let committed_epoch_measurement =
        measurement(4, &monitor, 200.0, 150.0, [0.0; 4], Some(Side::Right));
    assert_eq!(
        resolve_panel_measurement(&authority, &monitor, &committed_epoch_measurement).unwrap_err(),
        PanelResolutionError::StaleEpoch {
            reported: 4,
            current: 5
        }
    );
    assert_eq!(authority.snapshot().unwrap(), before);

    let next = DogSlot {
        epoch: ticket,
        ..authority.snapshot().unwrap()
    };
    authority.commit(ticket, next).unwrap();
    let fresh = measurement(5, &monitor, 200.0, 150.0, [0.0; 4], Some(Side::Right));
    let placement = placed(resolve_panel_measurement(&authority, &monitor, &fresh));
    assert_eq!(placement.epoch, 5);
    assert_eq!(placement.side(), Side::Right);
}

#[test]
fn stale_screen_work_area_or_dpi_measurement_is_rejected() {
    let key = "DISPLAY1|1920x1080@0,0";
    let work = Rect::new(0, 0, 1920, 1040);
    let monitor = area(key, work, 96);
    let dog = Rect::new(500, 400, 110, 110);
    let authority = Authority::new(slot(dog, &monitor, 2));
    let base = measurement(2, &monitor, 200.0, 150.0, [0.0; 4], Some(Side::Right));
    let before = authority.snapshot().unwrap();

    let mut wrong_key = base.clone();
    wrong_key.screen.monitor_key = "DISPLAY9|1920x1080@0,0".to_string();
    assert_eq!(
        resolve_panel_measurement(&authority, &monitor, &wrong_key).unwrap_err(),
        PanelResolutionError::StaleScreen {
            reported: "DISPLAY9|1920x1080@0,0".to_string(),
            current: key.to_string(),
        }
    );

    let other_monitor = area("DISPLAY9|1920x1080@0,0", work, 96);
    assert_eq!(
        resolve_panel_measurement(&authority, &other_monitor, &base).unwrap_err(),
        PanelResolutionError::StaleScreen {
            reported: key.to_string(),
            current: "DISPLAY9|1920x1080@0,0".to_string(),
        }
    );

    let mut wrong_work = base.clone();
    wrong_work.screen.work = Rect::new(0, 0, 1920, 1000);
    assert_eq!(
        resolve_panel_measurement(&authority, &monitor, &wrong_work).unwrap_err(),
        PanelResolutionError::StaleWorkArea {
            reported: Rect::new(0, 0, 1920, 1000),
            current: work,
        }
    );

    let mut wrong_dpi = base.clone();
    wrong_dpi.screen.dpi = 120;
    assert_eq!(
        resolve_panel_measurement(&authority, &monitor, &wrong_dpi).unwrap_err(),
        PanelResolutionError::StaleDpi {
            reported: 120,
            current: 96,
        }
    );

    let monitor_125 = area(key, work, 120);
    assert_eq!(
        resolve_panel_measurement(&authority, &monitor_125, &base).unwrap_err(),
        PanelResolutionError::StaleDpi {
            reported: 96,
            current: 120,
        }
    );

    let stale_slot = Authority::new(slot(dog, &monitor, 2));
    // 构造一个 DPI 未随显示器更新的权威槽：槽为 144，而当前屏幕/测量均为 120。
    let slot_150 = DogSlot::new(dog, key, 144, "idle").unwrap();
    let mut slot_150 = slot_150;
    slot_150.epoch = 2;
    let inconsistent_authority = Authority::new(slot_150);
    let current_125 = measurement(2, &monitor_125, 200.0, 150.0, [0.0; 4], Some(Side::Right));
    assert_eq!(
        resolve_panel_measurement(&inconsistent_authority, &monitor_125, &current_125).unwrap_err(),
        PanelResolutionError::StaleDpi {
            reported: 144,
            current: 120,
        }
    );
    assert_eq!(authority.snapshot().unwrap(), before);
    assert_eq!(stale_slot.snapshot().unwrap(), before);
}

#[test]
fn all_sides_insufficient_constrains_viewport_to_fit_and_revalidates_gap() {
    let monitor = area("tiny-work", Rect::new(0, 0, 300, 220), 96);
    let dog = Rect::new(140, 100, 80, 60);
    let authority = Authority::new(slot(dog, &monitor, 5));
    let full_metrics = PanelMetrics::new(260, 260);
    let raw = place(
        dog,
        &monitor,
        &full_metrics,
        Side::Right,
        GapPolicy::default(),
    )
    .unwrap();
    assert!(raw.degraded);
    assert!(raw.candidates.iter().all(|candidate| !candidate.fits));

    let measurement = measurement(5, &monitor, 260.0, 260.0, [0.0; 4], Some(Side::Right));
    let placement = placed(resolve_panel_measurement(
        &authority,
        &monitor,
        &measurement,
    ));
    assert_eq!(placement.side(), Side::Left);
    assert_eq!(placement.window_rect(), Rect::new(0, 0, 134, 220));
    assert_eq!(placement.content_rect(), Rect::new(0, 0, 134, 220));
    assert_eq!(placement.metrics.content_width, 134);
    assert_eq!(placement.metrics.content_height, 220);
    assert!(!placement.plan.degraded);
    assert!(placement.plan.chosen.fits);
    assert_eq!(placement.plan.chosen.overflow_px, 0);
    assert_eq!(placement.plan.gap_px, 6);
    assert_eq!(edge_gap(&placement, dog), 6);
    assert_eq!(placement.content_rect().intersection_area(&dog), 0);
    let scroll = placement.scroll.unwrap();
    assert_eq!(
        scroll,
        ScrollConstraint {
            viewport_width: 134,
            viewport_height: 220,
            content_width: 260,
            content_height: 260,
            max_offset_x: 126,
            max_offset_y: 40,
        }
    );
    assert!(scroll.scrolls_x());
    assert!(scroll.scrolls_y());
    assert_eq!(authority.snapshot().unwrap().visual_rect, dog);
}

#[test]
fn scroll_fallback_revalidates_scaled_gap_at_all_required_dpis() {
    let work = Rect::new(0, 0, 320, 240);
    let dog = Rect::new(120, 100, 80, 80);
    for (dpi, expected_gap) in [(96, 6), (120, 8), (144, 9)] {
        let monitor = area(&format!("scaled-{dpi}"), work, dpi);
        let authority = Authority::new(slot(dog, &monitor, 11));
        let measurement = measurement(11, &monitor, 300.0, 300.0, [0.0; 4], Some(Side::Right));
        let placement = placed(resolve_panel_measurement(
            &authority,
            &monitor,
            &measurement,
        ));
        let scroll = placement.scroll.unwrap();
        let full = PanelMetrics::from_dip(300.0, 300.0, [0.0; 4], dpi).unwrap();
        assert_eq!(placement.plan.gap_px, expected_gap, "dpi={dpi}");
        assert_eq!(edge_gap(&placement, dog), i64::from(expected_gap));
        assert!(placement.plan.chosen.fits);
        assert!(!placement.plan.degraded);
        assert!(monitor.work.contains(&placement.window_rect()));
        assert_eq!(placement.content_rect().intersection_area(&dog), 0);
        assert_eq!(scroll.content_width, full.content_width);
        assert_eq!(scroll.content_height, full.content_height);
        assert_eq!(
            scroll.max_offset_x,
            full.content_width - scroll.viewport_width
        );
        assert_eq!(
            scroll.max_offset_y,
            full.content_height - scroll.viewport_height
        );
        assert!(scroll.viewport_width > 0 && scroll.viewport_width <= work.width);
        assert!(scroll.viewport_height > 0 && scroll.viewport_height <= work.height);
        assert_eq!(authority.snapshot().unwrap().visual_rect, dog);
    }
}

#[test]
fn scroll_viewport_capacity_accounts_for_asymmetric_insets_once() {
    let monitor = area("inset-work", Rect::new(0, 0, 300, 220), 96);
    let dog = Rect::new(140, 100, 80, 60);
    let authority = Authority::new(slot(dog, &monitor, 6));
    let measurement = measurement(
        6,
        &monitor,
        260.0,
        260.0,
        [10.0, 20.0, 12.0, 8.0],
        Some(Side::Right),
    );
    let placement = placed(resolve_panel_measurement(
        &authority,
        &monitor,
        &measurement,
    ));
    assert_eq!(placement.side(), Side::Left);
    assert_eq!(placement.metrics.content_width, 124);
    assert_eq!(placement.metrics.content_height, 192);
    assert_eq!(placement.metrics.inset_left, 10);
    assert_eq!(placement.metrics.inset_top, 20);
    assert_eq!(placement.metrics.inset_right, 12);
    assert_eq!(placement.metrics.inset_bottom, 8);
    assert_eq!(placement.window_rect(), Rect::new(0, 0, 146, 220));
    assert_eq!(placement.content_rect(), Rect::new(10, 20, 124, 192));
    assert_eq!(edge_gap(&placement, dog), 6);
    assert_eq!(placement.content_rect().intersection_area(&dog), 0);
    assert!(monitor.work.contains(&placement.window_rect()));
    let scroll = placement.scroll.unwrap();
    assert_eq!(scroll.viewport_width, 124);
    assert_eq!(scroll.viewport_height, 192);
    assert_eq!(scroll.max_offset_x, 136);
    assert_eq!(scroll.max_offset_y, 68);
}

#[test]
fn no_usable_side_returns_explicit_unavailable_without_moving_dog() {
    let monitor = area("full-dog", Rect::new(0, 0, 160, 120), 96);
    let dog = Rect::new(0, 0, 160, 120);
    let authority = Authority::new(slot(dog, &monitor, 3));
    let first = measurement(3, &monitor, 200.0, 150.0, [0.0; 4], Some(Side::Right));
    let resolved = unavailable(resolve_panel_measurement(&authority, &monitor, &first));
    assert_eq!(resolved.reason, UnavailableReason::NoUsableSpace);
    assert_eq!(resolved.epoch, 3);
    assert_eq!(resolved.dog_rect, dog);
    assert_eq!(authority.snapshot().unwrap().visual_rect, dog);

    let monitor = area("inset-eats-room", Rect::new(0, 0, 200, 200), 96);
    let dog = Rect::new(60, 60, 80, 80);
    let authority = Authority::new(slot(dog, &monitor, 4));
    let second = measurement(4, &monitor, 300.0, 300.0, [60.0; 4], Some(Side::Left));
    let resolved = unavailable(resolve_panel_measurement(&authority, &monitor, &second));
    assert_eq!(resolved.reason, UnavailableReason::NoUsableSpace);
    assert_eq!(resolved.dog_rect, dog);
    assert_eq!(authority.snapshot().unwrap().visual_rect, dog);
}

#[test]
fn repeated_open_close_resolution_never_drifts_or_touches_authority() {
    let monitor = area("stable", Rect::new(0, 0, 1920, 1040), 120);
    let dog = Rect::new(700, 450, 100, 100);
    let authority = Authority::new(slot(dog, &monitor, 9));
    let before = authority.snapshot().unwrap();
    let before_stats = authority.stats().unwrap();
    let mut first: Option<(Rect, Rect, Side, i32)> = None;
    for _ in 0..10 {
        let measurement = measurement(
            9,
            &monitor,
            220.0,
            160.0,
            [4.0, 5.0, 2.0, 3.0],
            Some(Side::Left),
        );
        let placement = placed(resolve_panel_measurement(
            &authority,
            &monitor,
            &measurement,
        ));
        assert!(placement.scroll.is_none());
        let signature = (
            placement.window_rect(),
            placement.content_rect(),
            placement.side(),
            placement.plan.gap_px,
        );
        if let Some(expected) = first {
            assert_eq!(signature, expected, "第 10 次开合与首次不一致");
        } else {
            first = Some(signature);
        }
    }
    assert_eq!(authority.snapshot().unwrap(), before);
    assert_eq!(authority.stats().unwrap(), before_stats);

    let tiny = area("stable-scroll", Rect::new(0, 0, 300, 220), 96);
    let tiny_dog = Rect::new(140, 100, 80, 60);
    let tiny_authority = Authority::new(slot(tiny_dog, &tiny, 10));
    let tiny_before = tiny_authority.snapshot().unwrap();
    let tiny_stats = tiny_authority.stats().unwrap();
    let mut first_scroll: Option<(Rect, ScrollConstraint)> = None;
    for _ in 0..10 {
        let measurement = measurement(10, &tiny, 260.0, 260.0, [0.0; 4], Some(Side::Right));
        let placement = placed(resolve_panel_measurement(
            &tiny_authority,
            &tiny,
            &measurement,
        ));
        let signature = (placement.window_rect(), placement.scroll.unwrap());
        if let Some(expected) = first_scroll {
            assert_eq!(signature, expected);
        } else {
            first_scroll = Some(signature);
        }
    }
    assert_eq!(tiny_authority.snapshot().unwrap(), tiny_before);
    assert_eq!(tiny_authority.stats().unwrap(), tiny_stats);
}

#[test]
fn abnormal_measurements_are_rejected_and_huge_content_stays_bounded() {
    let monitor = area("normal", Rect::new(0, 0, 1920, 1040), 96);
    let dog = Rect::new(700, 450, 100, 100);
    let authority = Authority::new(slot(dog, &monitor, 4));
    let base = measurement(4, &monitor, 200.0, 150.0, [1.0; 4], None);

    for (width, height, expected) in [
        (0.0, 150.0, PanelResolutionError::InvalidContentSize),
        (-1.0, 150.0, PanelResolutionError::InvalidContentSize),
        (f64::NAN, 150.0, PanelResolutionError::InvalidContentSize),
        (
            200.0,
            f64::INFINITY,
            PanelResolutionError::InvalidContentSize,
        ),
        (
            1_000_001.0,
            150.0,
            PanelResolutionError::DimensionsOutOfRange,
        ),
        (0.1, 150.0, PanelResolutionError::DimensionsOutOfRange),
    ] {
        let mut bad = base.clone();
        bad.content_width_dip = width;
        bad.content_height_dip = height;
        assert_eq!(
            resolve_panel_measurement(&authority, &monitor, &bad).unwrap_err(),
            expected
        );
    }

    for (index, value, expected) in [
        (0, -0.1, PanelResolutionError::InvalidInset),
        (1, f64::NAN, PanelResolutionError::InvalidInset),
        (2, f64::INFINITY, PanelResolutionError::InvalidInset),
        (3, 1_000_001.0, PanelResolutionError::DimensionsOutOfRange),
    ] {
        let mut bad = base.clone();
        bad.insets_dip[index] = value;
        assert_eq!(
            resolve_panel_measurement(&authority, &monitor, &bad).unwrap_err(),
            expected
        );
    }

    for bad_monitor in [
        MonitorArea {
            key: String::new(),
            work: Rect::new(0, 0, 1920, 1040),
            dpi: 96,
        },
        MonitorArea {
            key: "bad-work".to_string(),
            work: Rect::new(0, 0, 0, 1040),
            dpi: 96,
        },
        MonitorArea {
            key: "bad-dpi-low".to_string(),
            work: Rect::new(0, 0, 1920, 1040),
            dpi: 47,
        },
        MonitorArea {
            key: "bad-dpi-high".to_string(),
            work: Rect::new(0, 0, 1920, 1040),
            dpi: 769,
        },
    ] {
        assert_eq!(
            resolve_panel_measurement(&authority, &bad_monitor, &base).unwrap_err(),
            PanelResolutionError::InvalidCurrentMonitor
        );
    }

    let huge = measurement(4, &monitor, 1_000_000.0, 1_000_000.0, [0.0; 4], None);
    let placement = placed(resolve_panel_measurement(&authority, &monitor, &huge));
    let scroll = placement.scroll.unwrap();
    assert_eq!(scroll.content_width, 1_000_000);
    assert_eq!(scroll.content_height, 1_000_000);
    assert!(scroll.max_offset_x > 0 && scroll.max_offset_y > 0);
    assert!(placement.metrics.content_width <= monitor.work.width);
    assert!(placement.metrics.content_height <= monitor.work.height);
    assert!(monitor.work.contains(&placement.window_rect()));
    assert_eq!(edge_gap(&placement, dog), 6);
    assert_eq!(authority.snapshot().unwrap().visual_rect, dog);
}

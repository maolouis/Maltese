use super::*;
use crate::geometry_authority::{px_to_dip, DogSlot, Intent, Rect};
use crate::panel_placement::{GapPolicy, Side};

const TTL_MS: u64 = 5_000;

fn monitor() -> MonitorArea {
    MonitorArea::new("DISPLAY1|1920x1080@0,0", Rect::new(0, 0, 1920, 1040), 96).unwrap()
}

fn dog_rect() -> Rect {
    Rect::new(600, 400, 120, 120)
}

fn slot_for(monitor: &MonitorArea, epoch: u64) -> DogSlot {
    let mut slot = DogSlot::new(dog_rect(), monitor.key.clone(), monitor.dpi, "idle").unwrap();
    slot.epoch = epoch;
    slot
}

fn authority_for(monitor: &MonitorArea) -> Authority {
    Authority::new(slot_for(monitor, 1))
}

fn measurement(epoch: u64, monitor: &MonitorArea) -> PanelMeasurement {
    PanelMeasurement::new(
        epoch,
        monitor,
        220.0,
        160.0,
        [2.0, 3.0, 1.0, 2.0],
        Some(Side::Right),
    )
}

fn current_measurement(authority: &Authority, monitor: &MonitorArea) -> PanelMeasurement {
    let epoch = authority.snapshot().unwrap().epoch;
    measurement(epoch, monitor)
}

fn create_generations(effects: &[PanelLifecycleEffect]) -> Vec<PanelGeneration> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::CreateWindow { generation } => Some(*generation),
            _ => None,
        })
        .collect()
}

fn show_windows(effects: &[PanelLifecycleEffect]) -> Vec<(PanelGeneration, ExecutablePlacement)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::ShowWindow {
                generation,
                placement,
            } => Some((*generation, placement.clone())),
            _ => None,
        })
        .collect()
}

fn hide_generations(effects: &[PanelLifecycleEffect]) -> Vec<PanelGeneration> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::HideWindow { generation } => Some(*generation),
            _ => None,
        })
        .collect()
}

fn reposition_windows(
    effects: &[PanelLifecycleEffect],
) -> Vec<(PanelGeneration, ExecutablePlacement)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::RepositionWindow {
                generation,
                placement,
            } => Some((*generation, placement.clone())),
            _ => None,
        })
        .collect()
}

fn destroy_generations(effects: &[PanelLifecycleEffect]) -> Vec<PanelGeneration> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::DestroyWindow { generation } => Some(*generation),
            _ => None,
        })
        .collect()
}

fn measurement_tickets(effects: &[PanelLifecycleEffect]) -> Vec<MeasurementTicket> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::RequestMeasurement { ticket } => Some(*ticket),
            _ => None,
        })
        .collect()
}

fn arm_ttls(effects: &[PanelLifecycleEffect]) -> Vec<(TtlTicket, u64)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::ArmTtl {
                ticket,
                deadline_ms,
            } => Some((*ticket, *deadline_ms)),
            _ => None,
        })
        .collect()
}

fn cancel_ttls(effects: &[PanelLifecycleEffect]) -> Vec<TtlTicket> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            PanelLifecycleEffect::CancelTtl { ticket } => Some(*ticket),
            _ => None,
        })
        .collect()
}

fn last_ticket(effects: &[PanelLifecycleEffect]) -> MeasurementTicket {
    *measurement_tickets(effects)
        .last()
        .expect("expected a RequestMeasurement effect")
}

fn begin_creating(lifecycle: &mut PanelLifecycle) -> (PanelGeneration, MeasurementTicket) {
    let effects = lifecycle.open();
    let generation = lifecycle.generation();
    assert_eq!(create_generations(&effects), vec![generation]);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    (generation, last_ticket(&effects))
}

/// 创建 -> 内容 ready -> 有效测量，返回 (generation, placement)。
fn drive_visible(
    lifecycle: &mut PanelLifecycle,
    authority: &Authority,
    monitor: &MonitorArea,
) -> (PanelGeneration, ExecutablePlacement) {
    let (generation, ticket) = begin_creating(lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    let outcome = lifecycle.complete_measurement(
        ticket,
        authority,
        monitor,
        &current_measurement(authority, monitor),
    );
    let MeasurementResult::Accepted(placement) = outcome.result else {
        panic!("expected accepted measurement, got {:?}", outcome.result);
    };
    let shows = show_windows(&outcome.effects);
    assert_eq!(shows.len(), 1);
    assert_eq!(shows[0].0, generation);
    assert_eq!(shows[0].1, placement);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
    (generation, placement)
}

#[test]
fn first_show_requires_created_window_content_ready_and_valid_measurement_in_any_order() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let measurement_now = current_measurement(&authority, &monitor);
    let policy = GapPolicy::default();

    // 顺序 A：创建 -> 内容 ready -> 测量。
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(!lifecycle.window_exists());
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    let outcome = lifecycle.complete_measurement(ticket, &authority, &monitor, &measurement_now);
    let MeasurementResult::Accepted(placement) = outcome.result else {
        panic!("expected accepted measurement");
    };
    let shows = show_windows(&outcome.effects);
    assert_eq!(shows.len(), 1);
    assert_eq!(shows[0].0, generation);
    assert_eq!(shows[0].1, placement);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
    assert_eq!(placement.plan.gap_px, 6);
    assert_eq!(placement.plan.chosen.gap_px, 6);
    assert!(policy.is_conformant(placement.plan.gap_px, monitor.dpi));
    assert!((4.0..=8.0).contains(&px_to_dip(placement.plan.gap_px, monitor.dpi)));
    // 重复 ready/open 不会二次显示。
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    assert!(lifecycle.open().is_empty());

    // 顺序 B：创建 -> 测量 -> 内容 ready；测量先到也不能提前显示。
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    let outcome = lifecycle.complete_measurement(ticket, &authority, &monitor, &measurement_now);
    assert!(matches!(outcome.result, MeasurementResult::Accepted(_)));
    assert!(outcome.effects.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    let ready = lifecycle.mark_content_ready(generation);
    assert_eq!(show_windows(&ready).len(), 1);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    // 顺序 C：内容 ready + 测量都到，但创建未完成，仍不能显示。
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    let outcome = lifecycle.complete_measurement(ticket, &authority, &monitor, &measurement_now);
    assert!(matches!(outcome.result, MeasurementResult::Accepted(_)));
    assert!(outcome.effects.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    let created = lifecycle.complete_create(generation, CreateCompletion::Created);
    assert_eq!(show_windows(&created).len(), 1);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
}

#[test]
fn stale_epoch_measurement_is_rejected_and_cannot_show_stale_geometry() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);

    let (generation, first_ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle.mark_content_ready(generation).is_empty());

    // 新的几何意图使所有在飞测量立即过期，提交新 epoch 后仍不能重用旧测量。
    let next_epoch = authority.begin(Intent::PanelChange).unwrap();
    assert_eq!(next_epoch, 2);
    let committed = authority
        .commit(next_epoch, slot_for(&monitor, next_epoch))
        .unwrap();
    assert_eq!(committed.epoch, 2);

    let stale = lifecycle.complete_measurement(
        first_ticket,
        &authority,
        &monitor,
        &measurement(1, &monitor),
    );
    assert_eq!(
        stale.result,
        MeasurementResult::Rejected(PanelResolutionError::StaleEpoch {
            reported: 1,
            current: 2,
        })
    );
    assert!(stale.effects.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    assert!(lifecycle.placement().is_none());

    // 旧票据即使带着当前 epoch 也不能再用。
    let old_ticket_again = lifecycle.complete_measurement(
        first_ticket,
        &authority,
        &monitor,
        &measurement(2, &monitor),
    );
    assert_eq!(old_ticket_again.result, MeasurementResult::StaleTicket);
    assert!(old_ticket_again.effects.is_empty());

    let fresh_ticket = lifecycle
        .request_measurement()
        .expect("new measurement ticket");
    assert_ne!(fresh_ticket, first_ticket);
    let accepted = lifecycle.complete_measurement(
        fresh_ticket,
        &authority,
        &monitor,
        &measurement(2, &monitor),
    );
    assert!(matches!(accepted.result, MeasurementResult::Accepted(_)));
    assert_eq!(show_windows(&accepted.effects).len(), 1);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    // 同一票据重复回调是过期的，不会二次显示或重定位。
    let duplicate = lifecycle.complete_measurement(
        fresh_ticket,
        &authority,
        &monitor,
        &measurement(2, &monitor),
    );
    assert_eq!(duplicate.result, MeasurementResult::StaleTicket);
    assert!(duplicate.effects.is_empty());
}

#[test]
fn mismatched_screen_or_invalid_dimensions_never_show_and_do_not_consume_future_measurements() {
    let monitor = monitor();
    let authority = authority_for(&monitor);

    // 非法尺寸：拒绝，不显示。
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    let mut invalid = current_measurement(&authority, &monitor);
    invalid.content_width_dip = 0.0;
    let rejected = lifecycle.complete_measurement(ticket, &authority, &monitor, &invalid);
    assert_eq!(
        rejected.result,
        MeasurementResult::Rejected(PanelResolutionError::InvalidContentSize)
    );
    assert!(rejected.effects.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);

    // 屏幕指纹不一致（工作区变了但测量仍旧）：按过期工作区拒绝。
    let changed_monitor = MonitorArea::new(
        monitor.key.clone(),
        Rect::new(0, 0, 1920, 1000),
        monitor.dpi,
    )
    .unwrap();
    let ticket = lifecycle.request_measurement().unwrap();
    let stale_screen = lifecycle.complete_measurement(
        ticket,
        &authority,
        &changed_monitor,
        &measurement(1, &monitor),
    );
    assert_eq!(
        stale_screen.result,
        MeasurementResult::Rejected(PanelResolutionError::StaleWorkArea {
            reported: monitor.work,
            current: changed_monitor.work,
        })
    );
    assert!(stale_screen.effects.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);

    let ticket = lifecycle.request_measurement().unwrap();
    let accepted = lifecycle.complete_measurement(
        ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert!(matches!(accepted.result, MeasurementResult::Accepted(_)));
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
}

#[test]
fn unavailable_placement_never_shows_panel() {
    let tiny = MonitorArea::new("tiny", Rect::new(0, 0, 100, 100), 96).unwrap();
    let slot = DogSlot::new(
        Rect::new(0, 0, 100, 100),
        tiny.key.clone(),
        tiny.dpi,
        "idle",
    )
    .unwrap();
    let authority = Authority::new(slot);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle.mark_content_ready(generation).is_empty());

    let outcome = lifecycle.complete_measurement(
        ticket,
        &authority,
        &tiny,
        &PanelMeasurement::new(0, &tiny, 220.0, 160.0, [0.0; 4], Some(Side::Right)),
    );
    assert_eq!(
        outcome.result,
        MeasurementResult::Unavailable(UnavailableReason::NoUsableSpace)
    );
    assert!(outcome.effects.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    assert!(!lifecycle.window_exists() || lifecycle.state() != PanelLifecycleState::Visible);
    assert!(lifecycle.placement().is_none());
}

#[test]
fn reentrant_open_during_creating_and_visible_never_creates_a_second_window() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);

    let effects = lifecycle.open();
    let generation = lifecycle.generation();
    let ticket = last_ticket(&effects);
    assert_eq!(create_generations(&effects), vec![generation]);

    // 创建中多次重入 open：只保留最初那一次 CreateWindow。
    for _ in 0..4 {
        assert!(lifecycle.open().is_empty());
    }
    assert_eq!(lifecycle.generation(), generation);
    assert_eq!(lifecycle.active_measurement_ticket(), Some(ticket));

    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    let outcome = lifecycle.complete_measurement(
        ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(show_windows(&outcome.effects).len(), 1);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    // 已显示后重入 open：不重复显示、不重新建窗。
    for _ in 0..4 {
        let effects = lifecycle.open();
        assert!(effects.is_empty());
        assert!(create_generations(&effects).is_empty());
        assert!(show_windows(&effects).is_empty());
    }
    assert_eq!(lifecycle.generation(), generation);
}

#[test]
fn close_during_creating_cancels_pending_create_or_destroys_unshown_window() {
    let monitor = monitor();
    let authority = authority_for(&monitor);

    // 情况 A：创建还在途时关闭，再立刻重开：合并成同一个窗口，旧测量票据作废。
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, first_ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle.close(1_000).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    assert!(lifecycle.active_measurement_ticket().is_none());

    let reopen = lifecycle.open();
    assert!(create_generations(&reopen).is_empty());
    let second_ticket = last_ticket(&reopen);
    assert_ne!(second_ticket, first_ticket);
    assert_eq!(lifecycle.generation(), generation);

    let stale = lifecycle.complete_measurement(
        first_ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(stale.result, MeasurementResult::StaleTicket);
    assert!(stale.effects.is_empty());

    assert!(lifecycle.mark_content_ready(generation).is_empty());
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    let outcome = lifecycle.complete_measurement(
        second_ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(show_windows(&outcome.effects).len(), 1);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    // 情况 B：创建完成但内容还没 ready 时关闭：直接销毁，不显示。
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    let close = lifecycle.close(1_000);
    assert_eq!(destroy_generations(&close), vec![generation]);
    assert!(show_windows(&close).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);

    let stale = lifecycle.complete_measurement(
        ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(stale.result, MeasurementResult::StaleTicket);
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    assert!(lifecycle.complete_destroy(generation).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Closed);

    let next = lifecycle.open();
    let next_generation = lifecycle.generation();
    assert!(next_generation > generation);
    assert_eq!(create_generations(&next), vec![next_generation]);
}

#[test]
fn reopen_during_destroying_waits_for_old_destroy_and_uses_a_new_generation() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, _) = drive_visible(&mut lifecycle, &authority, &monitor);
    let first_ticket = lifecycle.open();
    assert!(first_ticket.is_empty());

    let close = lifecycle.close(1_000);
    let (ttl_ticket, deadline) = arm_ttls(&close)[0];
    assert_eq!(deadline, 1_000 + TTL_MS);
    assert!(lifecycle
        .on_ttl_expired(ttl_ticket, deadline - 1)
        .is_empty());
    let destroy = lifecycle.on_ttl_expired(ttl_ticket, deadline);
    assert_eq!(destroy_generations(&destroy), vec![generation]);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);

    // 销毁中重入多次 open：只登记一次待重开，不立刻复用旧代也不新建第二个窗。
    for _ in 0..3 {
        assert!(lifecycle.open().is_empty());
    }
    assert!(lifecycle.pending_reopen());
    assert_eq!(lifecycle.generation(), generation);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);

    // 旧代的 TTL/重复销毁回调用旧票据无效；销毁确认后才分配新代。
    assert!(lifecycle
        .on_ttl_expired(ttl_ticket, deadline + 100)
        .is_empty());
    let destroyed = lifecycle.complete_destroy(generation);
    let next_generation = lifecycle.generation();
    assert_eq!(next_generation.get(), generation.get() + 1);
    assert_eq!(create_generations(&destroyed), vec![next_generation]);
    let new_ticket = last_ticket(&destroyed);
    assert_eq!(new_ticket.generation, next_generation);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    assert!(!lifecycle.pending_reopen());

    // 旧代/重复销毁与旧代创建回调一律忽略。
    assert!(lifecycle.complete_destroy(generation).is_empty());
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert_eq!(lifecycle.generation(), next_generation);

    // 旧代测量票据作废，新代必须重新走 创建 + ready + 测量。
    let old_generation_ticket = MeasurementTicket {
        generation,
        serial: 1,
    };
    let stale_old_generation = lifecycle.complete_measurement(
        old_generation_ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(stale_old_generation.result, MeasurementResult::StaleTicket);
    assert!(stale_old_generation.effects.is_empty());
    let stale = lifecycle.complete_measurement(
        new_ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert!(matches!(stale.result, MeasurementResult::Accepted(_)));
    assert!(stale.effects.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    assert!(lifecycle.mark_content_ready(next_generation).is_empty());
    let created = lifecycle.complete_create(next_generation, CreateCompletion::Created);
    assert_eq!(show_windows(&created).len(), 1);
    assert_eq!(show_windows(&created)[0].0, next_generation);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    // 另起一条：销毁中重开后又被关闭，旧代销毁完成进入 Closed，不再建窗。
    let mut cancelled = PanelLifecycle::new(TTL_MS);
    let (generation, _) = drive_visible(&mut cancelled, &authority, &monitor);
    let close = cancelled.close(1_000);
    let (ticket, deadline) = arm_ttls(&close)[0];
    assert_eq!(
        destroy_generations(&cancelled.on_ttl_expired(ticket, deadline)),
        vec![generation]
    );
    assert!(cancelled.open().is_empty());
    assert!(cancelled.pending_reopen());
    assert!(cancelled.close(2_000).is_empty());
    assert!(!cancelled.pending_reopen());
    let done = cancelled.complete_destroy(generation);
    assert!(done.is_empty());
    assert_eq!(cancelled.state(), PanelLifecycleState::Closed);
}

#[test]
fn pre_ready_measurement_is_discarded_when_geometry_refresh_is_requested() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());

    // 测量先到、内容还没 ready：先缓存落位但不显示。
    let first = lifecycle.complete_measurement(
        ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert!(matches!(first.result, MeasurementResult::Accepted(_)));
    assert!(first.effects.is_empty());
    assert!(lifecycle.placement().is_some());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);

    // 几何变化后请求刷新：旧的未显示落位必须立即清掉，不能借内容 ready 显示过期几何。
    let epoch = authority.begin(Intent::PanelChange).unwrap();
    authority.commit(epoch, slot_for(&monitor, epoch)).unwrap();
    let refreshed = lifecycle.request_measurement().unwrap();
    assert!(lifecycle.placement().is_none());
    let ready = lifecycle.mark_content_ready(generation);
    assert!(ready.is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);

    // 旧票据已消费，重复回调仍是过期；只有新 epoch 的新测量才能首次显示。
    let old =
        lifecycle.complete_measurement(ticket, &authority, &monitor, &measurement(epoch, &monitor));
    assert_eq!(old.result, MeasurementResult::StaleTicket);
    let fresh = lifecycle.complete_measurement(
        refreshed,
        &authority,
        &monitor,
        &measurement(epoch, &monitor),
    );
    assert!(matches!(fresh.result, MeasurementResult::Accepted(_)));
    assert_eq!(show_windows(&fresh.effects).len(), 1);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
}

#[test]
fn warm_reopen_reuses_window_and_stale_ttl_callbacks_are_ignored() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, placement) = drive_visible(&mut lifecycle, &authority, &monitor);

    let close = lifecycle.close(1_000);
    assert_eq!(hide_generations(&close), vec![generation]);
    let arms = arm_ttls(&close);
    assert_eq!(arms.len(), 1);
    let (first_ttl, first_deadline) = arms[0];
    assert_eq!(first_deadline, 1_000 + TTL_MS);
    assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);
    assert_eq!(lifecycle.active_ttl(), Some((first_ttl, first_deadline)));
    // HiddenWarm 期间重复 close 是幂等的。
    assert!(lifecycle.close(1_500).is_empty());
    assert_eq!(lifecycle.active_ttl(), Some((first_ttl, first_deadline)));
    // 未到 deadline 的提前回调无效。
    assert!(lifecycle
        .on_ttl_expired(first_ttl, first_deadline - 1)
        .is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);

    // 暖重开：取消旧 TTL、直接显示同一扇窗、再要一次测量；没有 CreateWindow。
    let reopen = lifecycle.open();
    assert!(create_generations(&reopen).is_empty());
    assert_eq!(cancel_ttls(&reopen), vec![first_ttl]);
    let shows = show_windows(&reopen);
    assert_eq!(shows.len(), 1);
    assert_eq!(shows[0].0, generation);
    assert_eq!(shows[0].1, placement);
    let refreshed_ticket = last_ticket(&reopen);
    assert_eq!(refreshed_ticket.generation, generation);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
    assert!(lifecycle.active_ttl().is_none());

    // 重开后旧 TTL 回调即使时间很大也不能销毁窗口。
    assert!(lifecycle
        .on_ttl_expired(first_ttl, first_deadline + 99_999)
        .is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    // 再关一次得到新票据；旧票据仍不能触发新暖窗口的销毁。
    let close_again = lifecycle.close(7_000);
    let (second_ttl, second_deadline) = arm_ttls(&close_again)[0];
    assert_ne!(second_ttl, first_ttl);
    assert_eq!(second_deadline, 7_000 + TTL_MS);
    assert!(lifecycle
        .on_ttl_expired(first_ttl, second_deadline)
        .is_empty());
    assert!(lifecycle
        .on_ttl_expired(second_ttl, second_deadline - 1)
        .is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);
    let destroy = lifecycle.on_ttl_expired(second_ttl, second_deadline);
    assert_eq!(destroy_generations(&destroy), vec![generation]);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);
    // TTL 重复回调不会再发第二次销毁。
    assert!(lifecycle
        .on_ttl_expired(second_ttl, second_deadline + 1)
        .is_empty());
}

#[test]
fn visible_measurement_refresh_repositions_and_stale_ticket_is_ignored() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, _) = drive_visible(&mut lifecycle, &authority, &monitor);

    let ticket = lifecycle.request_measurement().unwrap();
    let stale = lifecycle.complete_measurement(
        ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    let repositioned = reposition_windows(&stale.effects);
    assert_eq!(repositioned.len(), 1);
    assert_eq!(repositioned[0].0, generation);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    // 再请求一次会使上一张票据过期，旧结果不能挪窗。
    let stale_ticket = lifecycle.request_measurement().unwrap();
    let fresh_ticket = lifecycle.request_measurement().unwrap();
    assert_ne!(stale_ticket, fresh_ticket);
    let ignored = lifecycle.complete_measurement(
        stale_ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(ignored.result, MeasurementResult::StaleTicket);
    assert!(ignored.effects.is_empty());

    let accepted = lifecycle.complete_measurement(
        fresh_ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(reposition_windows(&accepted.effects).len(), 1);
}

#[test]
fn retention_protects_visible_close_and_defers_ttl_destroy_for_every_blocker() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let cases = [
        (
            RetentionState {
                request_generating: true,
                ..RetentionState::default()
            },
            RetentionReason::RequestGenerating,
        ),
        (
            RetentionState {
                editing: true,
                ..RetentionState::default()
            },
            RetentionReason::Editing,
        ),
        (
            RetentionState {
                unsaved_changes: true,
                ..RetentionState::default()
            },
            RetentionReason::UnsavedChanges,
        ),
        (
            RetentionState {
                persistence: PersistenceState::InFlight,
                ..RetentionState::default()
            },
            RetentionReason::PersistenceInFlight,
        ),
        (
            RetentionState {
                persistence: PersistenceState::TimedOut,
                ..RetentionState::default()
            },
            RetentionReason::PersistenceTimedOut,
        ),
        (
            RetentionState {
                persistence: PersistenceState::Failed,
                ..RetentionState::default()
            },
            RetentionReason::PersistenceFailed,
        ),
    ];

    for (blocker, reason) in cases {
        assert!(blocker.is_blocked());
        assert_eq!(blocker.blockers(), vec![reason]);

        // 保护存在时，Visible 的关闭请求被保留：不隐藏、不挂 TTL、不销毁。
        let mut lifecycle = PanelLifecycle::new(TTL_MS);
        let (generation, _) = drive_visible(&mut lifecycle, &authority, &monitor);
        assert!(lifecycle.update_retention(blocker).is_empty());
        let close = lifecycle.close(1_000);
        assert!(close.is_empty(), "reason={reason:?}");
        assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
        assert!(lifecycle.window_exists());
        assert!(lifecycle.active_ttl().is_none());
        assert_eq!(lifecycle.generation(), generation);

        // 保护解除后正常关闭才进入 HiddenWarm。
        assert!(lifecycle
            .update_retention(RetentionState::default())
            .is_empty());
        let close = lifecycle.close(1_000);
        assert_eq!(hide_generations(&close), vec![generation]);
        assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);

        // 暖窗口 TTL 到期时同一保护仍拦截销毁；解除后才补做销毁。
        let mut lifecycle = PanelLifecycle::new(TTL_MS);
        let (generation, _) = drive_visible(&mut lifecycle, &authority, &monitor);
        let close = lifecycle.close(1_000);
        let (ttl_ticket, deadline) = arm_ttls(&close)[0];
        assert!(lifecycle.update_retention(blocker).is_empty());
        let expired = lifecycle.on_ttl_expired(ttl_ticket, deadline);
        assert!(expired.is_empty(), "reason={reason:?}");
        assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);
        assert!(lifecycle.window_exists());
        assert!(lifecycle.is_destroy_deferred());
        assert!(lifecycle.active_ttl().is_none());

        // 仍有保护时不重复触发。
        assert!(lifecycle.update_retention(blocker).is_empty());
        assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);

        let destroy = lifecycle.update_retention(RetentionState::default());
        assert_eq!(destroy_generations(&destroy), vec![generation]);
        assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);
        assert!(!lifecycle.is_destroy_deferred());
        assert!(lifecycle
            .update_retention(RetentionState::default())
            .is_empty());
        assert!(lifecycle.complete_destroy(generation).is_empty());
        assert_eq!(lifecycle.state(), PanelLifecycleState::Closed);
    }
}

#[test]
fn deferred_destroy_waits_for_all_blockers_to_clear() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, _) = drive_visible(&mut lifecycle, &authority, &monitor);
    let close = lifecycle.close(1_000);
    let (ttl_ticket, deadline) = arm_ttls(&close)[0];

    let blocked = RetentionState {
        request_generating: true,
        editing: true,
        unsaved_changes: true,
        persistence: PersistenceState::TimedOut,
    };
    assert_eq!(blocked.blockers().len(), 4);
    lifecycle.update_retention(blocked);
    assert!(lifecycle.on_ttl_expired(ttl_ticket, deadline).is_empty());
    assert!(lifecycle.is_destroy_deferred());

    // 只解除一部分保护仍然保留。
    lifecycle.update_retention(RetentionState {
        editing: true,
        persistence: PersistenceState::Failed,
        ..RetentionState::default()
    });
    assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);
    assert!(lifecycle.is_destroy_deferred());

    // 最后一项解除后才发 DestroyWindow。
    let destroy = lifecycle.update_retention(RetentionState::default());
    assert_eq!(destroy_generations(&destroy), vec![generation]);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);
}

#[test]
fn ten_cold_open_close_cycles_allocate_one_new_generation_and_one_window_each() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let mut creates = Vec::new();
    let mut destroys = Vec::new();
    let mut shows = 0usize;

    for cycle in 0..10u64 {
        let now = 10_000 + cycle * 1_000;
        let effects = lifecycle.open();
        let generations = create_generations(&effects);
        assert_eq!(generations.len(), 1, "cycle={cycle}");
        let generation = generations[0];
        creates.push(generation.get());
        assert_eq!(generation.get(), cycle + 1);
        assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
        let ticket = last_ticket(&effects);

        assert!(lifecycle
            .complete_create(generation, CreateCompletion::Created)
            .is_empty());
        assert!(lifecycle.mark_content_ready(generation).is_empty());
        let outcome = lifecycle.complete_measurement(
            ticket,
            &authority,
            &monitor,
            &current_measurement(&authority, &monitor),
        );
        let windows = show_windows(&outcome.effects);
        assert_eq!(windows.len(), 1, "cycle={cycle}");
        assert_eq!(windows[0].0, generation);
        shows += 1;
        assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

        let close = lifecycle.close(now);
        assert_eq!(hide_generations(&close), vec![generation]);
        let (ttl_ticket, deadline) = arm_ttls(&close)[0];
        assert_eq!(deadline, now + TTL_MS);
        assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);

        let destroy = lifecycle.on_ttl_expired(ttl_ticket, deadline);
        assert_eq!(destroy_generations(&destroy), vec![generation]);
        destroys.push(generation.get());
        assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);

        assert!(lifecycle.complete_destroy(generation).is_empty());
        assert_eq!(lifecycle.state(), PanelLifecycleState::Closed);
    }

    assert_eq!(creates, (1..=10).collect::<Vec<_>>());
    assert_eq!(destroys, (1..=10).collect::<Vec<_>>());
    assert_eq!(shows, 10);
    assert_eq!(lifecycle.generation().get(), 10);
}

#[test]
fn ten_warm_open_close_cycles_reuse_one_window_and_cancel_stale_measurements() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, placement) = drive_visible(&mut lifecycle, &authority, &monitor);
    let mut shows = 1usize;
    let mut create_count = 1usize;
    let mut previous_ttl: Option<TtlTicket> = None;
    let mut stale_measurement: Option<MeasurementTicket> = None;

    for cycle in 0..10u64 {
        let now = 20_000 + cycle * 10_000;
        let close = lifecycle.close(now);
        assert_eq!(hide_generations(&close), vec![generation]);
        let (ttl_ticket, _) = arm_ttls(&close)[0];
        assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);

        // 上一轮重开后遗留的旧 TTL 回调在当前 HiddenWarm 中无效。
        if let Some(previous) = previous_ttl {
            assert!(lifecycle.on_ttl_expired(previous, now + 99_999).is_empty());
            assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);
            assert!(lifecycle.active_ttl().is_some());
        }
        // 上一轮暖重开索要的测量票据已被这次关闭作废，迟到结果不能挪窗或显示。
        if let Some(ticket) = stale_measurement {
            let stale = lifecycle.complete_measurement(
                ticket,
                &authority,
                &monitor,
                &current_measurement(&authority, &monitor),
            );
            assert_eq!(stale.result, MeasurementResult::StaleTicket);
            assert!(stale.effects.is_empty());
            assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);
        }

        let reopen = lifecycle.open();
        create_count += create_generations(&reopen).len();
        assert!(create_generations(&reopen).is_empty(), "cycle={cycle}");
        assert_eq!(cancel_ttls(&reopen), vec![ttl_ticket]);
        let windows = show_windows(&reopen);
        assert_eq!(windows.len(), 1, "cycle={cycle}");
        assert_eq!(windows[0].0, generation);
        assert_eq!(windows[0].1, placement);
        shows += 1;
        assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
        if let Some(previous) = previous_ttl {
            assert!(lifecycle.on_ttl_expired(previous, now + 99_999).is_empty());
            assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);
        }
        previous_ttl = Some(ttl_ticket);
        stale_measurement = Some(last_ticket(&reopen));
    }

    assert_eq!(create_count, 1);
    assert_eq!(shows, 11);
    assert_eq!(lifecycle.generation(), generation);

    let close = lifecycle.close(200_000);
    let (ttl_ticket, deadline) = arm_ttls(&close)[0];
    let destroy = lifecycle.on_ttl_expired(ttl_ticket, deadline);
    assert_eq!(destroy_generations(&destroy), vec![generation]);
    assert!(lifecycle.complete_destroy(generation).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Closed);
}

#[test]
fn duplicate_completion_callbacks_are_idempotent() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);

    // 重复创建完成回调只认第一次。
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle.mark_content_ready(generation).is_empty());
    assert!(lifecycle.mark_content_ready(generation).is_empty());

    let outcome = lifecycle.complete_measurement(
        ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(show_windows(&outcome.effects).len(), 1);
    assert!(lifecycle.complete_destroy(generation).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Visible);

    let close = lifecycle.close(1_000);
    let (ttl_ticket, deadline) = arm_ttls(&close)[0];
    let destroy = lifecycle.on_ttl_expired(ttl_ticket, deadline);
    assert_eq!(destroy_generations(&destroy), vec![generation]);
    assert!(lifecycle.complete_destroy(generation).is_empty());
    assert!(lifecycle.complete_destroy(generation).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Closed);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Created)
        .is_empty());
    assert!(lifecycle.open().iter().any(|effect| matches!(effect, PanelLifecycleEffect::CreateWindow { generation } if generation.get() == 2)));
}

#[test]
fn failed_creation_returns_to_closed_and_next_open_uses_new_generation() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, ticket) = begin_creating(&mut lifecycle);
    assert!(lifecycle
        .complete_create(generation, CreateCompletion::Failed)
        .is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Closed);
    assert!(!lifecycle.window_exists());
    assert!(lifecycle.active_measurement_ticket().is_none());
    let stale = lifecycle.complete_measurement(
        ticket,
        &authority,
        &monitor,
        &current_measurement(&authority, &monitor),
    );
    assert_eq!(stale.result, MeasurementResult::StaleTicket);

    let next = lifecycle.open();
    let next_generation = lifecycle.generation();
    assert_eq!(next_generation.get(), generation.get() + 1);
    assert_eq!(create_generations(&next), vec![next_generation]);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
}

#[test]
fn failed_persistence_prevents_creating_window_destruction() {
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, _) = begin_creating(&mut lifecycle);
    lifecycle.update_retention(RetentionState { unsaved_changes: true, persistence: PersistenceState::Failed, ..RetentionState::default() });
    assert!(lifecycle.close(0).is_empty());
    assert!(lifecycle.complete_create(generation, CreateCompletion::Created).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
    assert!(lifecycle.window_exists());
}

#[test]
fn partial_draft_write_defers_expired_ttl_until_retry() {
    let monitor = monitor();
    let authority = authority_for(&monitor);
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    drive_visible(&mut lifecycle, &authority, &monitor);
    let effects = lifecycle.close(100);
    let (ticket, deadline) = arm_ttls(&effects)[0];
    let mut pending = crate::panel_placement::controller::PendingDraft::default();
    assert!(pending.save_with(&mut lifecycle, b"latest".to_vec(), |journal, _| if journal { Ok(()) } else { Err("primary failed".into()) }).is_err());
    assert_eq!(pending.bytes(), Some(&b"latest"[..]));
    assert!(lifecycle.on_ttl_expired(ticket, deadline).is_empty());
    assert_eq!(lifecycle.state(), PanelLifecycleState::HiddenWarm);
    assert!(lifecycle.is_destroy_deferred());
    let effects = pending.save_with(&mut lifecycle, b"latest".to_vec(), |_, _| Ok(())).unwrap();
    assert_eq!(destroy_generations(&effects), vec![lifecycle.generation()]);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Destroying);
}

#[test]
fn retention_arriving_during_close_before_create_restores_measurement() {
    let mut lifecycle = PanelLifecycle::new(TTL_MS);
    let (generation, old_ticket) = begin_creating(&mut lifecycle);
    lifecycle.close(0);
    lifecycle.update_retention(RetentionState { unsaved_changes: true, persistence: PersistenceState::Failed, ..RetentionState::default() });
    let effects = lifecycle.complete_create(generation, CreateCompletion::Created);
    let new_ticket = last_ticket(&effects);
    assert_ne!(old_ticket, new_ticket);
    assert_eq!(lifecycle.state(), PanelLifecycleState::Creating);
}

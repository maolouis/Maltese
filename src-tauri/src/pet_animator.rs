//! Time based animation selection. Position stays owned by GeometryAuthority.
#![allow(dead_code)]
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Idle,
    Blink,
    Random,
    Sleep,
    Pet,
    Chin,
    Hug,
    TuckLeft,
    TuckRight,
    Wander,
    Drag,
}
#[derive(Debug)]
pub struct Animator {
    state: State,
    frame: usize,
    elapsed: Duration,
}
impl Default for Animator {
    fn default() -> Self {
        Self {
            state: State::Idle,
            frame: 0,
            elapsed: Duration::ZERO,
        }
    }
}
impl Animator {
    pub fn state(&self) -> State {
        self.state
    }
    pub fn frame(&self) -> usize {
        self.frame
    }
    pub fn set_state(&mut self, state: State) {
        if self.state != state {
            self.state = state;
            self.frame = 0;
            self.elapsed = Duration::ZERO;
        }
    }
    /// Restart playback from frame 0 for a freshly loaded clip without changing the state.
    pub fn reset_playback(&mut self) {
        self.frame = 0;
        self.elapsed = Duration::ZERO;
    }
    /// Advance using decoded frame durations, including all frames skipped during a stall.
    pub fn advance(&mut self, elapsed: Duration, delays: &[Duration]) {
        if delays.is_empty() {
            self.frame = 0;
            self.elapsed = Duration::ZERO;
            return;
        }
        self.frame %= delays.len();
        let minimum = Duration::from_millis(10);
        let cycle = delays.iter().map(|d| (*d).max(minimum)).sum::<Duration>();
        self.elapsed = self.elapsed.saturating_add(elapsed);
        if self.elapsed >= cycle {
            self.elapsed =
                Duration::from_nanos((self.elapsed.as_nanos() % cycle.as_nanos()) as u64);
        }
        while self.elapsed >= delays[self.frame].max(minimum) {
            self.elapsed -= delays[self.frame].max(minimum);
            self.frame = (self.frame + 1) % delays.len();
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn advances_and_resets_without_changing_state_on_each_frame() {
        let mut a = Animator::default();
        let delays = [Duration::from_millis(100), Duration::from_millis(200)];
        a.advance(Duration::from_millis(450), &delays);
        assert_eq!(a.frame(), 1);
        assert_eq!(a.state(), State::Idle);
        a.set_state(State::Pet);
        assert_eq!(a.frame(), 0);
        a.advance(Duration::from_millis(100), &delays);
        assert_eq!(a.frame(), 1);
    }

    #[test]
    fn reset_playback_restarts_frame_and_elapsed_without_changing_state() {
        let mut a = Animator::default();
        a.set_state(State::Pet);
        let delays = [Duration::from_millis(100), Duration::from_millis(200)];
        a.advance(Duration::from_millis(150), &delays);
        assert_eq!(a.frame(), 1);
        a.reset_playback();
        assert_eq!(a.frame(), 0);
        assert_eq!(a.state(), State::Pet);
        a.advance(Duration::from_millis(50), &delays);
        assert_eq!(a.frame(), 0, "elapsed must restart from zero");
        a.advance(Duration::from_millis(60), &delays);
        assert_eq!(a.frame(), 1);
    }
}

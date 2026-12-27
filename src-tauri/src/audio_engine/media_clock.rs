use std::time::{Duration, Instant};

// System media controls extrapolate between updates. Only correct their clock
// on a stall, recovery or meaningful drift, without pausing the decoder.
pub(super) struct MediaClock {
    pub timeline: u64,
    pub buffering: bool,
    anchor: (Instant, u64),
    last_motion: (Instant, u64),
}

impl MediaClock {
    pub fn new(timeline: u64, now: Instant, position: u64) -> Self {
        Self {
            timeline,
            buffering: false,
            anchor: (now, position),
            last_motion: (now, position),
        }
    }

    pub fn sample(&mut self, now: Instant, position: u64, speed: f32, force: bool) -> bool {
        let moved = position != self.last_motion.1;
        if moved {
            self.last_motion = (now, position);
        }
        let stalled = now.duration_since(self.last_motion.0) >= Duration::from_millis(600);
        let elapsed = now.duration_since(self.anchor.0).as_secs_f64();
        let expected = self.anchor.1 as f64 + elapsed * 1000.0 * speed as f64;
        let drifted = moved && (position as f64 - expected).abs() >= 400.0;
        if force || stalled != self.buffering || drifted {
            self.anchor = (now, position);
            self.buffering = stalled;
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn freezes_during_an_eight_second_stall_and_reanchors_on_motion() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut clock = MediaClock::new(1, start, 158_800);
        assert!(!clock.sample(at(200), 159_000, 1., false));
        assert!(!clock.sample(at(400), 159_000, 1., false));
        assert!(clock.sample(at(800), 159_000, 1., false));
        assert!(clock.buffering);
        // A metadata/volume event shouldn't restart the system clock.
        assert!(clock.sample(at(1200), 159_000, 1., true));
        assert!(clock.buffering);
        assert!(!clock.sample(at(8200), 159_000, 1., false));
        assert!(clock.sample(at(8400), 159_200, 1., false));
        assert!(!clock.buffering);
        assert!(!clock.sample(at(8600), 159_400, 1., false));
    }

    #[test]
    fn corrects_drift_even_if_the_worker_missed_the_stall() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut clock = MediaClock::new(7, start, 0);
        for tick in 1..=100 {
            assert!(!clock.sample(at(200 * tick), 300 * tick, 1.5, false));
        }
        assert!(clock.sample(at(28000), 30_150, 1.5, false));
        assert!(!clock.buffering);
        assert!(!clock.sample(at(28200), 30_450, 1.5, false));
    }
}

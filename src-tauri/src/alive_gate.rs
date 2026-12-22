//! Pure state machine for the `/alive` readiness handshake.
//!
//! Why this module exists (零依赖 std，方便 cargo/rustc 单测，不依赖 Tauri):
//! the loopback bridge is reachable from any local browser page, and the dsh
//! page is served from the same origin/URL to both the shell WebView and an
//! external browser. The shell therefore injects a per-document nonce and only
//! a matching (or legacy, missing-field) `/alive` may mark the page ready.
//! The comparison and the ready transition must happen atomically under the
//! same lock (see lib.rs `ALIVE_GATE`) so a slow `/alive` from an old document
//! cannot flip `ready=true` after a new page load rotated the nonce.

/// Parsed `/alive` body shape (wire parsing lives in lib.rs; this module stays
/// free of serde/Tauri dependencies on purpose).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AliveBody {
    /// JSON object with no `nonce` key: old client bundle compatibility.
    Legacy,
    /// `nonce` key present with JSON null: new bundle running without an
    /// injected shell nonce (external browser, or injection failed).
    Null,
    /// `nonce` key present with a string value.
    Nonce(String),
    /// Invalid JSON, non-object body, or non-string/non-null nonce value.
    Malformed,
}

/// Classification of one `/alive` request against the current page nonce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AliveVerdict {
    AcceptedCurrent,
    AcceptedLegacy,
    RejectedNull,
    RejectedMismatch,
    RejectedMalformed,
    RejectedNoCurrentNonce,
}

impl AliveVerdict {
    pub(crate) fn accepted(self) -> bool {
        matches!(self, Self::AcceptedCurrent | Self::AcceptedLegacy)
    }

    /// Log label. Never include the nonce value or the raw request body.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::AcceptedCurrent => "nonce=matched",
            Self::AcceptedLegacy => "nonce=legacy",
            Self::RejectedNull => "nonce=null",
            Self::RejectedMismatch => "nonce=mismatch",
            Self::RejectedMalformed => "nonce=malformed",
            Self::RejectedNoCurrentNonce => "no-current-nonce",
        }
    }
}

/// Result of handling one `/alive` request. `log_rejection` is rate-limited to
/// once per page load so a retrying external browser cannot flood the log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AliveDecision {
    pub(crate) verdict: AliveVerdict,
    pub(crate) log_rejection: bool,
}

/// What `on_page_load` should do with the current page's nonce. Kept as a pure
/// policy so tests can pin the lifecycle without Tauri's WebView events:
/// only a Started dsh document rotates; a Started non-dsh document clears the
/// old capability; Finished always reuses (never builds/rotates).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PageLoadPolicy {
    Rotate,
    Invalidate,
    Reuse,
}

pub(crate) fn page_load_policy(event_is_started: bool, is_dsh_page: bool) -> PageLoadPolicy {
    if !event_is_started {
        PageLoadPolicy::Reuse
    } else if is_dsh_page {
        PageLoadPolicy::Rotate
    } else {
        PageLoadPolicy::Invalidate
    }
}

/// Atomic `(nonce, ready, rejection_logged)` state shared by page loads, the
/// bridge `/alive` handler, and the nav-fallback watchdog.
#[derive(Debug)]
pub(crate) struct AliveGate {
    nonce: Option<String>,
    ready: bool,
    rejected_logged: bool,
}

impl AliveGate {
    pub(crate) const fn new() -> Self {
        Self {
            nonce: None,
            ready: false,
            rejected_logged: false,
        }
    }

    /// A new main document is starting: rotate the nonce and clear readiness.
    pub(crate) fn begin_page_load(&mut self, nonce: String) {
        self.nonce = Some(nonce);
        self.ready = false;
        self.rejected_logged = false;
    }

    /// A new server URL or manual reload invalidates the old document's
    /// capability as well as its readiness. Nothing may re-mark ready until a
    /// fresh page load installs a new nonce.
    pub(crate) fn invalidate(&mut self) {
        self.nonce = None;
        self.ready = false;
        self.rejected_logged = false;
    }

    pub(crate) fn current_nonce(&self) -> Option<&str> {
        self.nonce.as_deref()
    }

    pub(crate) fn is_ready(&self) -> bool {
        self.ready
    }

    pub(crate) fn handle_alive(&mut self, body: AliveBody) -> AliveDecision {
        let verdict = match body {
            AliveBody::Legacy => {
                // Old bundle: no `nonce` key. It may only authenticate when a
                // live document actually installed a nonce; otherwise a stale
                // pre-load `/alive` could mark an unrelated page ready.
                if self.nonce.is_some() {
                    AliveVerdict::AcceptedLegacy
                } else {
                    AliveVerdict::RejectedNoCurrentNonce
                }
            }
            AliveBody::Null => AliveVerdict::RejectedNull,
            AliveBody::Nonce(got) => match self.nonce.as_deref() {
                Some(expected) if got == expected => AliveVerdict::AcceptedCurrent,
                Some(_) => AliveVerdict::RejectedMismatch,
                None => AliveVerdict::RejectedNoCurrentNonce,
            },
            AliveBody::Malformed => AliveVerdict::RejectedMalformed,
        };

        if verdict.accepted() {
            self.ready = true;
            AliveDecision {
                verdict,
                log_rejection: false,
            }
        } else {
            let log_rejection = !self.rejected_logged;
            self.rejected_logged = true;
            AliveDecision {
                verdict,
                log_rejection,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gate_with(nonce: &str) -> AliveGate {
        let mut gate = AliveGate::new();
        gate.begin_page_load(nonce.to_string());
        gate
    }

    #[test]
    fn missing_field_is_legacy_only_when_a_page_is_loaded() {
        let mut page = gate_with("n1");
        let d = page.handle_alive(AliveBody::Legacy);
        assert_eq!(d.verdict, AliveVerdict::AcceptedLegacy);
        assert!(page.is_ready());

        let mut no_page = AliveGate::new();
        let d = no_page.handle_alive(AliveBody::Legacy);
        assert_eq!(d.verdict, AliveVerdict::RejectedNoCurrentNonce);
        assert!(!no_page.is_ready());
    }

    #[test]
    fn matching_nonce_sets_ready() {
        let mut page = gate_with("n1");
        let d = page.handle_alive(AliveBody::Nonce("n1".into()));
        assert_eq!(d.verdict, AliveVerdict::AcceptedCurrent);
        assert!(page.is_ready());
    }

    #[test]
    fn null_nonce_is_rejected_and_never_sets_ready() {
        let mut page = gate_with("n1");
        let d = page.handle_alive(AliveBody::Null);
        assert_eq!(d.verdict, AliveVerdict::RejectedNull);
        assert!(!page.is_ready());
    }

    #[test]
    fn mismatch_is_rejected_and_never_sets_ready() {
        let mut page = gate_with("n1");
        let d = page.handle_alive(AliveBody::Nonce("n2".into()));
        assert_eq!(d.verdict, AliveVerdict::RejectedMismatch);
        assert!(!page.is_ready());
    }

    #[test]
    fn malformed_and_non_string_are_rejected() {
        let mut page = gate_with("n1");
        let d = page.handle_alive(AliveBody::Malformed);
        assert_eq!(d.verdict, AliveVerdict::RejectedMalformed);
        assert!(!page.is_ready());
    }

    #[test]
    fn nonce_without_current_page_is_rejected() {
        let mut page = AliveGate::new();
        let d = page.handle_alive(AliveBody::Nonce("n1".into()));
        assert_eq!(d.verdict, AliveVerdict::RejectedNoCurrentNonce);
        assert!(!page.is_ready());
    }

    #[test]
    fn new_page_rotates_nonce_and_clears_ready() {
        let mut page = gate_with("n1");
        assert!(page.handle_alive(AliveBody::Nonce("n1".into())).verdict.accepted());
        assert!(page.is_ready());
        page.begin_page_load("n2".into());
        assert!(!page.is_ready());
        assert_eq!(page.handle_alive(AliveBody::Nonce("n1".into())).verdict, AliveVerdict::RejectedMismatch);
        assert!(!page.is_ready());
        assert!(page.handle_alive(AliveBody::Nonce("n2".into())).verdict.accepted());
        assert!(page.is_ready());
    }

    #[test]
    fn invalidate_clears_nonce_and_ready() {
        let mut page = gate_with("n1");
        page.handle_alive(AliveBody::Nonce("n1".into()));
        page.invalidate();
        assert!(!page.is_ready());
        assert_eq!(page.current_nonce(), None);
        assert_eq!(page.handle_alive(AliveBody::Legacy).verdict, AliveVerdict::RejectedNoCurrentNonce);
        assert_eq!(page.handle_alive(AliveBody::Nonce("n1".into())).verdict, AliveVerdict::RejectedNoCurrentNonce);
        assert!(!page.is_ready());
    }

    #[test]
    fn rejection_is_logged_once_per_page_load() {
        let mut page = gate_with("n1");
        assert!(page.handle_alive(AliveBody::Null).log_rejection);
        assert!(!page.handle_alive(AliveBody::Null).log_rejection);
        assert!(!page.handle_alive(AliveBody::Nonce("n2".into())).log_rejection);
        page.begin_page_load("n3".into());
        assert!(page.handle_alive(AliveBody::Null).log_rejection);
    }

    #[test]
    fn started_dsh_page_rotates_nonce() {
        assert_eq!(page_load_policy(true, true), PageLoadPolicy::Rotate);
    }

    #[test]
    fn started_non_dsh_page_invalidates_nonce() {
        assert_eq!(page_load_policy(true, false), PageLoadPolicy::Invalidate);
    }

    #[test]
    fn finished_never_rotates_or_rebuilds_nonce() {
        assert_eq!(page_load_policy(false, true), PageLoadPolicy::Reuse);
        assert_eq!(page_load_policy(false, false), PageLoadPolicy::Reuse);
    }
}

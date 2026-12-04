// SPDX-License-Identifier: AGPL-3.0-only
//! Integrity-alert classification (MYND-427 task 2).
//!
//! Decides when the engine must raise the hard, honest integrity alert
//! (`SYNC_INTEGRITY_ALERT`, `src/lib/load-bearing-copy.ts`) — never silently
//! accepting a rollback / non-extending head, from one input:
//!
//! - a pull-path failure ([`PullError`]): a rejected rollback, a MAC/structural
//!   head-verify failure, or a head_id inconsistency are integrity events; a
//!   transient (network / 401 / 429 / cursor-expired / bad-response) is NOT — it
//!   is an availability/recoverable condition, not server misbehaviour.
//!
//! The convergence-verdict half this module used to carry is gone with the
//! classifier that fed it (myne-md/myne audit, section 8.1 item 1): a VV-log
//! `Fork` classifier existed, nothing in the engine ever called it, and a
//! `verdict_raises_integrity_alert` with no producer could only be tested, never
//! reached. The §6 out-of-band advisory that IS shipped is the SYNC-40 device
//! eye-compare over `head_fingerprint` (`useHeadFingerprintCompare`), which needs
//! no verdict from this module. If a convergence detector lands later it belongs
//! beside the cycle that records `vv_log`, and this doc is where the decision
//! will be visible.
//!
//! The copy honesty (it says "possible", never claims general tamper-detection)
//! is pinned in `load-bearing-copy.ts`; this module only decides *whether* to show
//! it, so the engine has one place that maps signals → the alert.

use super::engine::PullError;

/// `true` when a pull failure is an integrity event (rollback / forged or
/// malformed head), as opposed to a transient/availability error.
pub fn pull_error_is_integrity_failure(e: &PullError) -> bool {
    matches!(
        e,
        PullError::RollbackRejected
            | PullError::HeadInvalid
            | PullError::HeadIdMismatch
            // Only AFTER the repair has run once (myne-md/myne#1032): a `0x03` head whose signer
            // survives a binding-store refresh names a device this vault does not vouch for, which
            // is the same class of claim as a forged head. The ordinary first-contact case never
            // reaches this function, because the cycle retries with the refreshed halves first.
            | PullError::HeadSignerUnknown
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::sync::transport::TransportError;

    #[test]
    fn rollback_and_bad_head_are_integrity_failures() {
        assert!(pull_error_is_integrity_failure(
            &PullError::RollbackRejected
        ));
        assert!(pull_error_is_integrity_failure(&PullError::HeadInvalid));
        assert!(pull_error_is_integrity_failure(&PullError::HeadIdMismatch));
        // Escalation, after the repair has run (myne-md/myne#1032): a device-signed head whose
        // signer survives a binding-store refresh is the vault saying "this device is not one of
        // mine", which is the tampering class and not a transient failure.
        assert!(pull_error_is_integrity_failure(
            &PullError::HeadSignerUnknown
        ));
    }

    #[test]
    fn transient_errors_are_not_integrity_failures() {
        for e in [
            PullError::Unauthenticated,
            PullError::RateLimited,
            PullError::CursorExpired,
            PullError::BadResponse,
            PullError::Transport(TransportError::Network),
        ] {
            assert!(!pull_error_is_integrity_failure(&e), "{e:?} must not alarm");
        }
    }
}

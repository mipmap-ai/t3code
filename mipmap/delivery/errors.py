from __future__ import annotations


class DeliveryError(Exception):
    """Base fail-closed error for the isolated Mipmap local delivery pipeline."""


class PathGuardError(DeliveryError):
    """Raised when a path violates containment, symlink, or production-path rules."""


class PolicyViolationError(DeliveryError):
    """Raised when a request violates local-shadow, signing, updater, or credential policy."""


class ManifestError(DeliveryError):
    """Raised when mipmap/features.json is missing, malformed, or fails validation."""


class TreeValidationError(DeliveryError):
    """Raised when the source repository tree or git state fails validation."""


class IdentityError(DeliveryError):
    """Raised when an artifact fails fork branding, bundle identity, or updater checks."""


class IntegrityError(DeliveryError):
    """Raised when content-addressed hashes, manifests, or receipts fail verification."""


class EvidenceError(DeliveryError):
    """Raised when build, check, or journey evidence is missing, incomplete, or tampered."""


class ChannelError(DeliveryError):
    """Raised when shadow channel staging, promotion, or atomic rollback fails."""


class CommandExecutionError(DeliveryError):
    """Raised when a pipeline build, check, or journey command fails."""


class InstallError(DeliveryError):
    """Raised when safe local app installation or rollback fails."""

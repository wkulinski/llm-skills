export function isComposePortConflict(error) {
    return /address already in use|port is already allocated|ports? are not available|failed to bind (?:host )?port|bind for .* failed/i.test(String(error?.message ?? error));
}


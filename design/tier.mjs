// Subsystem selects the tier from change class and round count.
export function selectTier({ changeClass = 'mutation', roundCount = 0, completionAttempt = false } = {}) {
  if (completionAttempt || roundCount > 0) return 'deep';
  if (changeClass === 'batch') return 'standard';
  return 'fast';
}

export function tierNeedsCapture(tier) {
  return tier === 'standard' || tier === 'deep';
}

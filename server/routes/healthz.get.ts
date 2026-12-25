// Liveness/readiness probe target. No state, no logging.
export default defineEventHandler(() => ({ ok: true }))

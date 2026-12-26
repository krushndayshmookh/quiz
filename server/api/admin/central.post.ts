import { randomUUID } from 'node:crypto'
import { central } from '../../utils/central'
import { state } from '../../utils/state'

// The admin page calls this when it comes back from the login server, to get its token.
export default defineEventHandler((event) => {
  if (!central.takeTicket(event.node.req, event.node.res)) {
    throw createError({ statusCode: 401, message: 'Signing in did not work. Please try again.' })
  }
  // Keep a running session's token, so signing in on a second device does not end the first.
  state.adminToken ??= randomUUID()
  return { token: state.adminToken }
})

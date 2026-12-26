import { central } from '../../utils/central'

export default defineEventHandler((event) => central.login(event.node.req, event.node.res))

import { central } from '../../utils/central'

export default defineEventHandler((event) => central.callback(event.node.req, event.node.res))

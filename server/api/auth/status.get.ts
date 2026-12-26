import { central } from '../../utils/central'

export default defineEventHandler(() => ({ central: central.enabled }))

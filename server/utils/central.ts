import { createCentralLogin } from './central-login'

// Sign-in for the admin page through the central login server. Players never sign in.
export const central = createCentralLogin({ page: '/admin' })

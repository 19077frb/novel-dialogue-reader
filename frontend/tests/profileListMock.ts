import { vi } from 'vitest'
import type * as profiles from '../src/api/profiles'

// Consumers of the profile list use real cache keys, with no service access.
export const { profileKeys } = await vi.importActual<typeof profiles>('../src/api/profiles')
export const fetchProfiles = vi.fn<typeof profiles.fetchProfiles>()

import { execFileSync } from 'node:child_process'

import type { FactoryEvent, Store } from './store.ts'

const prUrl = (event: FactoryEvent) => `https://github.com/${event.repo}/pull/${event.pr}`
const prName = (event: FactoryEvent) => `${event.repo} pull request #${event.pr} (design ${event.design})`

// The events that mean the owner has something to do, or that a build has stopped. Every other event is
// progress the owner does not need on their phone.
const NOTICES: Partial<Record<FactoryEvent['type'], (event: FactoryEvent) => string>> = {
  'pr waiting on owner': (event) => `${prName(event)} is waiting for your review: ${prUrl(event)}`,
  'pr ready to merge': (event) => `${prName(event)} is approved and ready to merge: ${prUrl(event)}`,
  'pr needs attention': (event) => `${prName(event)} needs attention: the factory could not finish it. ${prUrl(event)}`,
  'pr closed': (event) => `${prName(event)} was closed, so the build stopped: ${prUrl(event)}`,
  'design finished': (event) => `${event.repo}: design ${event.design} is built, and every pull request is merged.`,
  'design abandoned': (event) => `${event.repo}: design ${event.design} was abandoned.`,
  'build refused for space': (event) => `${event.repo}: the build of design ${event.design} stopped because the disk is low on free space.`,
}

export function noticeFor(event: FactoryEvent): string | null {
  return NOTICES[event.type]?.(event) ?? null
}

// Records every event as before, and sends the owner a notice for the ones in NOTICES.
export function notifyingStore(store: Store, send: (message: string) => void): Store {
  return {
    ...store,
    record(event) {
      store.record(event)
      const notice = noticeFor(event)
      if (notice) send(notice)
    },
  }
}

// A sender that runs FACTORY_NOTIFY_COMMAND with the message on its standard input, or null when it is not
// set. A failed send is reported and never stops the build.
export function commandSender(command: string | undefined, warn: (message: string) => void = console.error): ((message: string) => void) | null {
  if (!command?.trim()) return null
  return (message) => {
    try {
      execFileSync('sh', ['-c', command], { input: message, stdio: ['pipe', 'ignore', 'pipe'], timeout: 30_000 })
    } catch (error) {
      warn(`factory: the notify command failed, so this notice was not sent: ${message}\n${(error as Error).message}`)
    }
  }
}

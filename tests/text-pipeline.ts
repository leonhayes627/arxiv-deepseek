// Transport, queue and recovery fixtures deliberately run without a TeX
// installation. Select the explicit text-only output for their paid branch.
// Recompilation and previews still exercise the regular layout path.
import * as tasks from '../src/lib/pipeline'
export * from '../src/lib/pipeline'

export function enqueue(input: string, preview = false, preservePages = false, revision?: string) {
  return tasks.enqueue(input, preview, preservePages, revision, 'text')
}

export function paperAction(id: string, action: tasks.PaperAction, updatedAt?: string, revision?: string) {
  return tasks.paperAction(id, action, updatedAt, revision, 'text')
}

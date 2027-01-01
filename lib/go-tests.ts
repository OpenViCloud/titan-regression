// The outcome of a `go test -test.v` run, read from its output, for a spec that reports each Go test as a case.
export type GoMark = 'PASS' | 'FAIL' | 'SKIP'
// setupError: what stopped the run before its tests, when something did.
export interface GoRun { code: number, marks: Record<string, GoMark>, setupError?: string }

// Only a top-level test's line starts at column 0; a subtest's is indented.
export function goMarks(output: string): Record<string, GoMark> {
  const marks: Record<string, GoMark> = {}
  for (const line of output.split('\n')) {
    const mark = /^--- (PASS|FAIL|SKIP): (\S+)/.exec(line)
    if (mark !== null) {
      marks[mark[2]] = mark[1] as GoMark
    }
  }
  return marks
}

// What makes the whole run red, whatever the cases say: a setup that failed, a failed test that no case names, or an exit
// code no failed test explains (the run's own timeout, a killed process). '' when none of them.
export function redOutsideCases(run: GoRun, cases: string[]): string {
  if (run.setupError !== undefined) {
    return `the run did not start: ${run.setupError}`
  }
  const failed = Object.keys(run.marks).filter((name) => run.marks[name] === 'FAIL')
  const unnamed = failed.filter((name) => !cases.includes(name))
  if (unnamed.length > 0) {
    return `failed tests that no case names: ${unnamed.join(', ')}`
  }
  if (run.code !== 0 && failed.length === 0) {
    return `exit ${run.code} with no failed test`
  }
  return ''
}

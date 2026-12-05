// Developer output for generative UI: shadcn.io's AI components as vocabulary entries
// (assistant-ui docs: generative-ui, "Extending the vocabulary" and "Spec mode"). A host that shows
// commits, test runs and the like opts in to this vocabulary in place of the plain one:
//   <AgentProvider toolkit={devGenerativeUI} instructions={devGenerativeUIInstructions}>...</AgentProvider>
import type { GenerativeUILibrary } from "@assistant-ui/generative-ui/react"
import { CheckIcon, CircleDashedIcon, CircleXIcon, FlaskConicalIcon, XIcon } from "lucide-react"
import { Fragment } from "react"
import { z } from "zod"
import { styledGenerativeUILibrary } from "@harness-ui/ui/components/assistant-ui/elements/generative-ui"
import { createGenerativeUI } from "@harness-ui/ui/components/generative-ui"
import { CodeBlock, CodeBlockContent } from "@harness-ui/ui/components/shadcnio/code-block"
import {
  PackageInfo,
  PackageInfoChangeType,
  PackageInfoContent,
  PackageInfoDependencies,
  PackageInfoDependency,
  PackageInfoDescription,
  PackageInfoHeader,
  PackageInfoName,
  PackageInfoVersion,
} from "@harness-ui/ui/components/shadcnio/package-info"
import { SchemaDisplay } from "@harness-ui/ui/components/shadcnio/schema-display"
import {
  Commit,
  CommitActions,
  CommitContent,
  CommitCopyButton,
  CommitFile,
  CommitFileAdditions,
  CommitFileChanges,
  CommitFileDeletions,
  CommitFileIcon,
  CommitFileInfo,
  CommitFilePath,
  CommitFiles,
  CommitFileStatus,
  CommitHash,
  CommitHeader,
  CommitInfo,
  CommitMessage,
  CommitMetadata,
  CommitSeparator,
  CommitTimestamp,
} from "@harness-ui/ui/components/shadcnio/commit"
import {
  EnvironmentVariable,
  EnvironmentVariableCopyButton,
  EnvironmentVariableGroup,
  EnvironmentVariableName,
  EnvironmentVariableRequired,
  EnvironmentVariables,
  EnvironmentVariablesContent,
  EnvironmentVariablesHeader,
  EnvironmentVariablesTitle,
  EnvironmentVariablesToggle,
  EnvironmentVariableValue,
} from "@harness-ui/ui/components/shadcnio/environment-variables"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@harness-ui/ui/components/trace"

const commitProps = z.object({
  message: z.string().describe("The commit's subject line."),
  hash: z.string().describe("The full commit hash; the card shows its first 7 characters."),
  author: z.string().optional(),
  date: z.string().optional().describe("When it was committed, as an ISO 8601 date."),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.enum(["added", "modified", "deleted", "renamed"]),
      additions: z.number().optional().describe("Lines added."),
      deletions: z.number().optional().describe("Lines removed."),
    }),
  ),
})

const testResultsProps = z.object({
  tests: z.array(
    z.object({
      name: z.string(),
      status: z.enum(["passed", "failed", "skipped"]),
      error: z.string().optional().describe("A failed test's message: what was expected and what was received."),
    }),
  ),
})

// Test Results is a pattern (shadcn.io/ui/test-results): the run is one line that opens on a
// line per test, a failed one opening on its error. Titles carry the counts and say Failed or
// Skipped, since the icons and the red are not read out.
const TEST_ICONS = { passed: <CheckIcon />, failed: <XIcon />, skipped: <CircleDashedIcon /> }
const TEST_PREFIXES = { passed: "", failed: "Failed ", skipped: "Skipped " }

const stackTraceProps = z.object({
  stack: z.string().describe("The stack as the runtime prints it: the error on the first line, then one frame per line."),
})

const environmentVariablesProps = z.object({
  variables: z.array(
    z.object({
      name: z.string(),
      value: z.string(),
      required: z.boolean().optional(),
    }),
  ),
})

const packageInfoProps = z.object({
  name: z.string().describe("The package's name, as in package.json."),
  currentVersion: z.string().optional().describe("The version installed before the change."),
  newVersion: z.string().optional().describe("The version after it, or the only version."),
  changeType: z.enum(["major", "minor", "patch", "added", "removed"]).optional(),
  description: z.string().optional(),
  dependencies: z.array(z.object({ name: z.string(), version: z.string().optional() })).optional(),
})

// A body's field; an object lists its own fields one level down.
const schemaField = z.object({
  name: z.string(),
  type: z.string().describe("string, integer, boolean, object, array..."),
  description: z.string().optional(),
  required: z.boolean().optional(),
})
const schemaFields = z.array(schemaField.extend({ properties: z.array(schemaField).optional() }))
const schemaDisplayProps = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().describe("The endpoint's path; each {param} in it is highlighted."),
  description: z.string().optional(),
  parameters: z
    .array(schemaField.extend({ location: z.enum(["path", "query", "header"]).optional() }))
    .optional(),
  requestBody: schemaFields.optional(),
  responseBody: schemaFields.optional(),
})

const devGenerativeUILibrary: GenerativeUILibrary = {
  Commit: {
    description:
      "A git commit: its message, hash, author and time, with the files it changed (opened by a click).",
    properties: commitProps,
    slots: [],
    render: ({ message, hash, author, date, files }: z.infer<typeof commitProps>) => (
      <Commit>
        <CommitHeader collapsible={files.length > 0}>
          <CommitInfo>
            <CommitMessage>{message}</CommitMessage>
            <CommitMetadata>
              <CommitHash>{hash.slice(0, 7)}</CommitHash>
              {author ? (
                <>
                  <CommitSeparator />
                  <span>{author}</span>
                </>
              ) : null}
              {date ? (
                <>
                  <CommitSeparator />
                  <CommitTimestamp date={new Date(date)} />
                </>
              ) : null}
            </CommitMetadata>
          </CommitInfo>
          <CommitActions>
            <CommitCopyButton hash={hash} />
          </CommitActions>
        </CommitHeader>
        <CommitContent>
          <CommitFiles>
            {files.map((file) => (
              <CommitFile key={file.path}>
                <CommitFileInfo>
                  <CommitFileStatus status={file.status} />
                  <CommitFileIcon />
                  <CommitFilePath>{file.path}</CommitFilePath>
                </CommitFileInfo>
                <CommitFileChanges>
                  <CommitFileAdditions count={file.additions ?? 0} />
                  <CommitFileDeletions count={file.deletions ?? 0} />
                </CommitFileChanges>
              </CommitFile>
            ))}
          </CommitFiles>
        </CommitContent>
      </Commit>
    ),
  },
  TestResults: {
    description: "A test run: one line with its counts, opening on each test and a failed test's error.",
    properties: testResultsProps,
    slots: [],
    render: ({ tests }: z.infer<typeof testResultsProps>) => {
      const failed = tests.filter((test) => test.status === "failed").length
      const skipped = tests.filter((test) => test.status === "skipped").length
      return (
        <Trace>
          <TraceCollapsible defaultOpen={failed > 0}>
            <TraceCollapsibleTrigger>
              <TraceLine status={failed > 0 ? "error" : undefined}>
                <TraceIcon>
                  <FlaskConicalIcon aria-hidden="true" />
                </TraceIcon>
                <TraceTitle>
                  Ran {tests.length} tests{failed > 0 && `, ${failed} failed`}
                  {skipped > 0 && `, ${skipped} skipped`}
                </TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <Trace>
                {tests.map((test, index) => {
                  const line = (
                    <TraceLine status={test.status === "failed" ? "error" : undefined}>
                      <TraceIcon>{TEST_ICONS[test.status]}</TraceIcon>
                      <TraceTitle>
                        {TEST_PREFIXES[test.status]}
                        {test.name}
                      </TraceTitle>
                    </TraceLine>
                  )
                  return test.error ? (
                    <TraceCollapsible key={index}>
                      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
                      <TraceCollapsibleContent>
                        <CodeBlock size="sm">
                          <CodeBlockContent className="max-h-64" wrap>
                            {test.error}
                          </CodeBlockContent>
                        </CodeBlock>
                      </TraceCollapsibleContent>
                    </TraceCollapsible>
                  ) : (
                    <Fragment key={index}>{line}</Fragment>
                  )
                })}
              </Trace>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Trace>
      )
    },
  },
  // Stack Trace is a pattern (shadcn.io/ui/stack-trace); this is its usage code. Frames from
  // node_modules stay muted, so the ones the user can fix stand out.
  StackTrace: {
    description: "An error with its stack trace: one line naming the error, opening on its frames.",
    properties: stackTraceProps,
    slots: [],
    render: ({ stack }: z.infer<typeof stackTraceProps>) => {
      const [error, ...frames] = stack.split("\n").map((line) => line.trim())
      return (
        <Trace>
          <TraceCollapsible>
            <TraceCollapsibleTrigger>
              <TraceLine status="error">
                <TraceIcon>
                  <CircleXIcon aria-hidden="true" />
                </TraceIcon>
                <TraceTitle>Failed: {error}</TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <div className="flex flex-col gap-2 rounded-md bg-muted p-3 font-mono text-xs">
                <p className="text-destructive">{error}</p>
                <ol>
                  {frames.map((frame, index) => (
                    <li className={frame.includes("node_modules") ? undefined : "text-foreground"} key={index}>
                      {frame}
                    </li>
                  ))}
                </ol>
              </div>
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Trace>
      )
    },
  },
  EnvironmentVariables: {
    description:
      "Environment variables, names and values; the values stay masked until the user reveals them.",
    properties: environmentVariablesProps,
    slots: [],
    render: ({ variables }: z.infer<typeof environmentVariablesProps>) => (
      <EnvironmentVariables>
        <EnvironmentVariablesHeader>
          <EnvironmentVariablesTitle />
          <EnvironmentVariablesToggle />
        </EnvironmentVariablesHeader>
        <EnvironmentVariablesContent>
          {variables.map((variable) => (
            <EnvironmentVariable key={variable.name} name={variable.name} value={variable.value}>
              <EnvironmentVariableGroup className="shrink-0">
                <EnvironmentVariableName />
                {variable.required ? <EnvironmentVariableRequired /> : null}
              </EnvironmentVariableGroup>
              <EnvironmentVariableGroup>
                <EnvironmentVariableValue />
                <EnvironmentVariableCopyButton />
              </EnvironmentVariableGroup>
            </EnvironmentVariable>
          ))}
        </EnvironmentVariablesContent>
      </EnvironmentVariables>
    ),
  },
  PackageInfo: {
    description:
      "A package: its name, version (or the change from one version to another) and dependencies.",
    properties: packageInfoProps,
    slots: [],
    render: ({ description, dependencies, ...pkg }: z.infer<typeof packageInfoProps>) => (
      <PackageInfo {...pkg}>
        <PackageInfoHeader>
          <PackageInfoName />
          <PackageInfoChangeType />
        </PackageInfoHeader>
        <PackageInfoVersion />
        {description ? <PackageInfoDescription>{description}</PackageInfoDescription> : null}
        {dependencies?.length ? (
          <PackageInfoContent>
            <PackageInfoDependencies>
              {dependencies.map((dependency) => (
                <PackageInfoDependency key={dependency.name} {...dependency} />
              ))}
            </PackageInfoDependencies>
          </PackageInfoContent>
        ) : null}
      </PackageInfo>
    ),
  },
  SchemaDisplay: {
    description: "An API endpoint: its method and path, its parameters, and the fields of its request and response bodies.",
    properties: schemaDisplayProps,
    slots: [],
    render: (props: z.infer<typeof schemaDisplayProps>) => <SchemaDisplay {...props} />,
  },
}

/** assistant-ui's vocabulary plus the developer output above. */
export const { toolkit: devGenerativeUI, instructions: devGenerativeUIInstructions } = createGenerativeUI({
  ...styledGenerativeUILibrary,
  ...devGenerativeUILibrary,
})

# Aigent Chat

A VS Code sidebar for chatting with OpenAI or an OpenAI-compatible endpoint. Its agent loop includes built-in workspace file tools and Bash, plus tools from MCP servers you configure. Built-in tools use the same host-side permission system as MCP tools.

Use **Tools** beside the message box to enable or disable individual built-in tools and MCP commands for the next turn, or choose **Enable all** / **Disable all**. Built-in tools are grouped together; MCP commands are grouped by server. **Refresh commands** reloads the catalog and may request server startup acceptance. All tools are enabled by default, and selections stay with each chat's draft. Sending a message captures its selection and resets the next draft to all tools.

Each sent turn has its own **Tools** button. During generation, changes apply to upcoming model requests and dispatch; switching a tool off cancels its pending approval or running call. Completed turns show the recorded selection; **Fork & edit** carries that selection into the new draft. Disabling every MCP command skips MCP startup for that turn. Tool selection does not grant permissions or bypass Workspace Trust.

## Install and run

Install `aigent-chat-<version>.vsix` using **Extensions → … → Install from VSIX**. Open the Aigent activity-bar icon or run **Aigent: Open Chat** from the command palette.

After upgrading, run **Developer: Reload Window** before saving settings. If a window still has the previous settings registration, Aigent checks for that before writing and explains how to reload.

For development, use Node.js 22 or newer:

```sh
npm ci
npm run check
npm test
npm run compile
```

Press **F5** to open an Extension Development Host. To build an installable extension:

```sh
npm run package
```

The extension itself runs on VS Code 1.99 or newer, including remote extension hosts. Model requests and local MCP processes run on the extension host, so `localhost` refers to that host.

### Release a new version

Releases are published on GitHub. Each one has a `v<version>` tag and the matching VSIX attached. The release commands use the [GitHub CLI](https://cli.github.com/) (`gh`), signed in with `gh auth login`.

#### Short version

```sh
git add -A
git commit -m "Describe the change"
npm test
npm version patch
npm run package
git push --follow-tags
v=$(node -p "require('./package.json').version")
gh release create "v$v" "aigent-chat-$v.vsix" --generate-notes
```
or in powershell those last two lines become:
```sh
$v = (Get-Content package.json -Raw | ConvertFrom-Json).version
gh release create "v$v" "aigent-chat-$v.vsix" --generate-notes
```

These commands use POSIX shell syntax (Git Bash, macOS or Linux). In PowerShell, set the version with `$v = node -p "require('./package.json').version"`.

#### Step by step

1. **Commit your work.** Commit everything that belongs in the release with `git add` and `git commit`. You can push to `main` directly or merge a pull request first. `npm version` refuses to run if the working tree has uncommitted changes.

2. **Test, then increment the version.**

   ```sh
   npm test
   npm version patch
   ```

   `npm version patch` increments the patch number (for example, `0.1.25` becomes `0.1.26`) and updates `package.json` and `package-lock.json`. It also commits those files with the new version as the message and creates an annotated tag such as `v0.1.26`. Use `minor` or `major` instead of `patch` to increment those parts, or give an explicit version such as `npm version 0.2.0`.

3. **Build the VSIX.**

   ```sh
   npm run package
   ```

   This runs the type check and build, then creates `aigent-chat-<version>.vsix` using the version in the root `package.json`. VSIX files are listed in `.gitignore`, so they are not committed. Packaging allows a missing repository URL and leaves relative Markdown links unchanged.

4. **Push the commits and the tag.**

   ```sh
   git push --follow-tags
   ```

   This pushes `main` and the annotated tags that point to the pushed commits, including the new version tag.

5. **Create the GitHub release.**

   ```sh
   gh release create v0.1.26 aigent-chat-0.1.26.vsix --generate-notes
   ```

   This creates a release for the tag and attaches the VSIX. `--generate-notes` writes release notes from the commits since the previous release. To write your own notes, use `--notes "..."` or `--notes-file <file>` instead.

To install a release, download its VSIX from the repository's **Releases** page. In VS Code, run **Extensions: Install from VSIX...** and reload if prompted. The installed version appears in Aigent's Settings page.

## Project instructions

When a new chat begins, Aigent looks for `agents.md` in the main folder (the first VS Code workspace folder). Filename matching ignores case, including `AGENTS.md`; if several variants exist, `AGENTS.md` takes priority. Only the root folder is checked.

The file appears in an expandable **Workspace instructions (agents.md)** block above the conversation and is included as user context before the first prompt in every model request. Loading it does not start a model response. Missing or blank files add no context; read failures show a warning and leave chat available.

Each chat saves its own copy. Reopening or forking a chat preserves that copy; start a new chat to pick up file edits. Existing chats are left as saved. Windows without a workspace folder add no project instructions.

## File links

Chat file references are clickable. Inline code also recognizes standalone filenames such as `package.json` and `.gitignore`. Lines and columns start at 1. References also work in user messages and tool results; fenced code blocks in assistant Markdown stay plain code.

File detection uses message syntax without scanning the filesystem. Files are resolved only when clicked. Relative paths are checked exactly against each open workspace folder, with a picker when several folders contain the same path. Absolute paths refer to the extension host filesystem, including when using a remote extension host. Missing files produce a notice; filenames are not searched recursively. Unchanged Markdown is cached within a bounded rendering cache.

## Changed files

Built-in **write** and **edit** tools record changed files above the message box, with each filename and its net `+added -removed` line counts. Click a file to open the native VS Code diff editor against its read-only chat original. Parent paths distinguish files with the same name.

The first edit saves the file's original bytes in the workspace's `.aigentcode/changes/<chat-id>/` folder. Later edits keep the same original, and reopening a chat restores its list. New files compare against an empty original; files restored to their original content disappear from the list. Forks begin their own change history. Binary originals show a **Binary** label instead of text statistics.

Only files touched by built-in **write** and **edit** enter the list. Counts compare their saved originals with current files when the chat updates. Workspace searches skip `.aigentcode` snapshots. Keep this local storage out of source control if you do not want to share chat originals; deleting it removes the saved comparison versions.

## Configure your provider

Open the gear button in the sidebar or run **Aigent: Chat Settings**.

Valid changes save automatically as you edit. Leaving Settings saves the current values once more. Invalid fields or JSON show an error so you can correct them.

Create named **Model profiles** with **Add**, edit each profile's connection and generation controls, and choose a default for new chats. **Remove** deletes a profile from the catalog; chats using it fall back to the default. Profile IDs remain stable when you rename profiles. Profiles and the default selection are user-level settings (`aigent.modelProfiles` and `aigent.defaultProfileId`); project overrides are ignored.

Use the **model** and **reasoning effort** selectors beside the message box to choose independently for each chat. These choices persist when reopening or forking a chat. The effort selector offers only the profile's declared **Supported reasoning efforts**, plus **Provider default**, which omits the parameter. Enter supported efforts as a comma-separated list, such as `low, medium, high, xhigh`; each name is sent exactly as written, so provider-specific names work. `none` explicitly asks the provider not to reason, and `off` is reserved for **Provider default**. Configure the available levels manually from your endpoint's documentation; the standard models API does not advertise them. An empty supported list hides the effort selector and uses provider defaults.

Selectors are disabled while that chat is generating. Sending captures its model configuration and effort for the complete turn, including tool-loop continuations. Other chats can run different profiles concurrently. Each assistant turn records its profile name, model ID, and effort.

On first launch after upgrading, the previous single-model settings become the initial profile and its key moves into endpoint-bound SecretStorage. The previous user-level reviewer route is preserved separately. Legacy configuration values remain available for older installations; edit profiles in this version. A credential reference can be shared explicitly by profiles using the same normalized endpoint. Changing a profile or reviewer endpoint requires setting a key for that endpoint; saved keys are never automatically forwarded to another endpoint.

| Setting | Behavior |
| --- | --- |
| API endpoint | Base URL, such as `https://api.openai.com/v1` or `http://localhost:1234/v1`. `/responses` or `/chat/completions` is appended. A URL already ending in either route also works. |
| API format | **Responses** (default) or **Chat Completions**. Select the format your endpoint implements; there is no silent fallback or duplicate request. |
| API key | The **Set API key** button opens a masked VS Code input. The key is stored in SecretStorage, never sent to the webview or saved in chat files. Submit a blank key to remove it for unauthenticated local endpoints. |
| Model | Any model ID supported by your endpoint. The initial value is `gpt-4.1`; change it to use a reasoning model. |
| Maximum context (tokens) | Optional context-window capacity for this profile. Blank by default. Adds a fraction and percentage to the context meter; only affects the display. |
| Temperature | Blank omits the parameter. Otherwise 0–2. Some reasoning models reject this parameter. |
| Default reasoning effort | Initial effort for this profile. **Provider default** omits reasoning parameters. Other values must be included in **Supported reasoning efforts**. The chatbox can override this value. |
| Reasoning summaries | Request `summary: auto` when reasoning is explicitly enabled in Responses mode. |
| Expand details | Expand thinking summaries and tool calls by default. Individual disclosures can always be opened or closed. |
| Collapse details when complete | Collapse each thinking block and tool call when it finishes. Enable **Expand details** as well to watch activity while it runs. Completed details can still be reopened. |
| Show chats from other workspaces | List chats started in other workspace folders in **Chat history** (`aigent.showOtherWorkspaceChats`, on by default). When off, only chats from the current main folder are listed, plus the selected chat and any chat that is still running. Older chats whose folder cannot be determined are always listed. |
| Iteration limit | Maximum model requests per user turn (default 25). Prevents an endless tool loop. |
| Tool result limit (characters) | Retain the first 20,000 text characters per tool result by default (`aigent.maxToolResultChars`). Longer results include a notice telling the model how many characters were omitted. The notice is additional to the limit; images are unaffected. Set to 0 for unlimited. Applies to newly executed tools, including errors, and their saved replay context. |
| Timeout | Per-model-request and per-tool-call timeout (default 180 seconds). MCP connection/discovery has a 30-second maximum. |
| System instructions | Included in every model request. |

Nonsecret settings use VS Code configuration under `aigent.*`. Model profiles, reviewer settings, and user permission controls always save to user settings. Other shared settings update an existing workspace/folder override where present; otherwise they save to user settings. The same values can be edited in VS Code's Settings UI or JSON.

Responses preserves provider output items, including encrypted reasoning state, across agent iterations, chat turns, and forks using the same profile, credential reference, endpoint, API format, and model. When switching profiles, models, or endpoints, requests retain visible messages and paired tool exchanges while excluding opaque reasoning, provider item IDs, and provider-specific metadata from other configurations. Original history stays intact in storage. Older turns without routing metadata use this portable representation. Models must still support the conversation's images and fit its history within their context window.

Thinking disclosures prefer an API-provided summary when present; otherwise they show plaintext reasoning returned by the endpoint, including Responses `content[].text` and Chat Completions `reasoning_content` or `reasoning`. Summaries are labeled **Thinking summary**; raw reasoning is labeled **Thinking**. Streamed reasoning remains visible even when a compatible server omits it from the completed item. Older saved chats recover previously hidden plaintext from their stored API context when reopened. Encrypted reasoning is never shown as text or decrypted by the extension. OpenAI does not expose its internal chain of thought; local servers may expose their models' full reasoning. Capabilities and supported parameters depend on the chosen model and endpoint.

Implementation follows [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling) and [OpenAI reasoning guidance](https://developers.openai.com/api/docs/guides/reasoning), and uses the [official MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.x).

## Built-in Bash

`bash` executes Bash source in a VS Code integrated terminal dedicated to one chat. Its permission selector is `@builtin/bash`. Bash availability is displayed separately from MCP status and contributes to the total tool count. Every call requires Workspace Trust and host authorization; enabling Bash grants no permission.

The execution host determines shell selection: local Windows uses Git for Windows' `bin/bash.exe`; Linux, including SSH, WSL, and container workspace hosts, uses ordinary Bash on that host. Remote Windows, macOS, and browser-only hosts are unavailable in this release. A remote Linux workspace uses its Linux filesystem and environment, regardless of the desktop OS. The real-host compatibility matrix remains pending; see [terminal smoke tests](TERMINAL_SMOKE_TESTS.md).

The first authorized call creates a transient terminal without taking focus. It starts in the first workspace folder, or the extension host's home directory in an empty window. `cd`, exported variables, functions, and other shell state persist across calls, turns, and chat switches. Chats run independently; calls within a chat serialize. Forks inherit history but start with fresh shells and no temporary grants. Normal interactive startup files and the inherited environment apply. Windows launch options retain the workspace directory; a startup file that changes it requires a new authorization decision before source is dispatched.

**Show terminal** opens the selected chat's existing terminal. **Reset terminal** cancels its work and discards shell state and temporary grants. **Close chat** saves the conversation and releases its terminal and grants; reopening it starts fresh. Deleting a chat, manually closing its terminal, configuration/workspace changes, extension shutdown, or window reload also lose shell state. Saved history contains results, never live terminal handles, process IDs, permissions, or environment state. Switching chats keeps live state.

Configure these options in VS Code Settings or user JSON:

| Setting | Default and behavior |
| --- | --- |
| `aigent.bash.enabled` | `true`; disabling cancels Bash work and disposes owned terminals. |
| `aigent.bash.windowsPath` | Empty discovers Git Bash. A user/application-level absolute path to Git for Windows' `bin/bash.exe`; project overrides are ignored. WSL `bash.exe` and the `git-bash.exe` GUI launcher are rejected. |
| `aigent.bash.linuxPath` | Empty discovers executable Bash in standard locations/PATH on the workspace host. User/application-level absolute executable override; project overrides are ignored. |

Calls accept `command` and an optional integer `timeout_ms` (1–3,600,000). Omitted timeouts use the captured `aigent.requestTimeoutSeconds` value. Approval and startup time are excluded from execution timeout. There is no per-call working-directory argument. Results combine stdout/stderr as supplied by the terminal, normalize terminal controls incrementally, and distinguish completion, nonzero or unknown exit status, timeout, interruption, terminal closure, and capture failure. Captured normalized output is bounded at 1,048,576 UTF-16 characters while excess output continues draining. `aigent.maxToolResultChars` applies once to retained output; completion metadata and capture-truncation notices remain visible even with a very small limit. Setting the retention limit to zero does not disable the capture bound.

The tool runs foreground commands to completion. There is no model-driven interactive stdin or detached-job management. Interactive programs eventually time out. Stop and timeout send Ctrl+C only to the owned execution; a shell that cannot be established as idle is disposed. Disposing a terminal does not guarantee termination of detached descendants. No commands are automatically replayed after uncertain outcomes. Startup files, aliases, background children, and commands that modify integration can affect later calls. Visible terminals accept user input: ownership controls lifecycle and routing, not exclusive OS access. Unexpected observed executions invalidate pending Bash decisions and temporary grants; busy terminals refuse model dispatch. The public API cannot fully exclude manual input racing dispatch.

## Built-in workspace file tools

Trusted workspaces expose `read`, `edit`, `write`, `grep`, `find`, and `ls` as built-in tools. Paths resolve from the first workspace folder and remain confined to it, including through symbolic links. Without an open workspace folder, these tools are unavailable. Their permission selectors are `@builtin/read`, `@builtin/edit`, `@builtin/write`, `@builtin/grep`, `@builtin/find`, and `@builtin/ls`.

`read` returns UTF-8 text by line or PNG, JPEG, GIF, and WebP images. `edit` atomically replaces exact unique passages, or ranges selected by their start and end text; failed edits report nearby or duplicate matches with line numbers, and `write` atomically creates or replaces text files. Mutations detect conflicting external changes. `grep` uses VS Code's bundled ripgrep, falling back to `rg` on the host PATH, honors nested `.gitignore` rules, and skips symbolic links, `.git` metadata, and binary files. `find` lists regular files matching a glob, honors nested `.gitignore` rules unless `includeIgnored` is set, and always skips `.git` metadata; `ls` lists immediate entries. All tools require Workspace Trust and host authorization. File execution uses the configured request timeout, excluding approval waits; cancellation stops traversal and search subprocesses and cleans pending writes.

When migrating from a file MCP server, update file permission selectors such as `files/read` to `@builtin/read`; existing MCP selectors still govern only that named server. Remove the old file server configuration if you no longer need its separate tools.

If Bash is unavailable, ordinary chat and usable file or MCP tools still work. Check the status, supported execution host, configured executable, and Workspace Trust. Missing or disabled VS Code shell integration returns a diagnostic without sending the requested script; there is no blind `sendText` fallback. Check `terminal.integrated.shellIntegration.enabled` and startup files, then reset the chat terminal. A shell command that disables integration requires a fresh shell. The extension does not install Bash, modify dotfiles, or change terminal profiles or global shell-integration settings. Older custom system instructions may still claim that tools are MCP-only; edit those prompts if needed. User-authored prompts are preserved.

## Connect MCP servers

The MCP servers editor accepts a JSON object with `mcpServers` keyed by unique server names (letters, numbers, underscores, or hyphens). A `command` selects stdio; a `url` selects Streamable HTTP. Enabled servers are connected at the start of each turn, their tool lists are discovered (including pagination), and their tools are offered as function calls to the model. Connections close at the end of the turn. Tool names are qualified with the server name and a stable hash to avoid collisions.

For example:

```json
{
  "mcpServers": {
    "time": {
      "command": "uvx",
      "args": ["mcp-server-time"]
    }
  }
}
```

Local stdio server:

```json
{
  "mcpServers": {
    "local": {
      "command": "node",
      "args": ["C:/tools/my-mcp-server/server.js"],
      "cwd": "${workspaceFolder}",
      "env": { "SERVICE_TOKEN": "${secret:service-token}" }
    }
  }
}
```

Remote Streamable HTTP server:

```json
{
  "mcpServers": {
    "remote": {
      "url": "https://your-server.example/mcp",
      "headers": { "Authorization": "Bearer ${secret:remote-token}" }
    }
  }
}
```

For a legacy SSE server, use `"type": "sse"` and its SSE URL. Headers apply to both the SSE connection and message POSTs. Set `"enabled": false` to disable a server. Explicit `"type": "stdio"` and `"type": "http"` are also supported.

In VS Code's `settings.json`, set `aigent.mcpServers` to the inner server map. Existing array configurations continue to load and appear in the new format in the editor; saving writes the named server map. The Settings page also displays the installed extension version.

Use **Set MCP secret** to save a named credential in SecretStorage. `${secret:NAME}` resolves that credential; `${env:NAME}` resolves an environment variable on the extension host. `${workspaceFolder}` resolves the first workspace folder. Stdio inherits the SDK's standard environment plus your explicit `env` values. Executables and arguments are passed separately, without a shell; use an executable available on the extension host.

MCP tools require host-side authorization immediately before dispatch. The default is **ask** for every tool. VS Code Workspace Trust gates all MCP connections and execution, and new or changed server configurations need acceptance before startup. The Settings page automatically saves valid edits and accepts the displayed MCP configuration for the current workspace. Otherwise a startup card shows the launch command, argument vector, working directory, endpoint, and credential-reference names. Secret values are never resolved into those cards. Acceptance fingerprints live in extension storage outside the repository. Server failures appear in the sidebar, while other available servers remain usable. Tool errors return to the model so it can recover. Built-in Bash uses direct terminal integration and never enters the accepted MCP-server set. Remote OAuth flows, MCP sampling, elicitation, prompts, and resource browsing are not implemented; use configured headers for remote authentication.

Text, structured data, and embedded text resources from tools are sent back to the model. Image tool results can be passed to vision models in Responses mode. In Chat Completions mode, tool messages accept text, so returned images remain visible in the UI but the model receives a text placeholder.

## Tool permissions

Policies apply to both MCP and built-in tools. Existing broad user policies such as `"allow"` or `{ "*": "allow" }` also cover built-ins. To ask specifically for Bash and deny file reading, use `{ "*": "allow", "@builtin/bash": "ask", "@builtin/read": "deny" }`. Explicit denies and invalid policy block execution in Normal, Auto, and Always modes. Built-ins skip MCP configuration acceptance; file tools are confined to the first workspace folder, while Bash uses direct terminal integration. Bash permission cards and Auto review include host-owned shell path/type, host location, known directories, generation, startup requirement, and persistent-state semantics. Exact grants additionally bind the shell generation and known current directory. They do not guarantee identical effects in a mutable environment.

Argument globs perform string matching. They do not parse shell syntax or establish a filesystem sandbox: an allowed prefix cannot establish that a compound command is safe.

**Migration:** older releases executed tools automatically. Existing installations now ask by default; no automatic allowlist is created. To explicitly restore automatic tool authorization, set `"aigent.permission": "allow"` in **user settings**. Server acceptance and Workspace Trust still apply.

The Settings page has a JSON editor for the user policy. It saves `aigent.permission` and `aigent.permissionMode` to user settings even when project overrides exist. The displayed policy sources and approval traces explain which scopes contribute to a decision. All permission and MCP operations currently use the **first workspace folder**, shown in Settings; they do not independently govern every root in a multi-root workspace.

Use a scalar `"allow"`, `"ask"`, or `"deny"`, or an ordered selector map:

```json
{
  "aigent.permission": {
    "*": "ask",
    "@builtin/read": "allow",
    "@builtin/find": "allow",
    "@builtin/write": "ask",
    "github/delete_repository": "deny"
  },
  "aigent.permissionMode": "normal"
}
```

Selectors use configured server IDs and original tool names, separated at the first slash. Both components are case sensitive. Model-facing hashed aliases and tool descriptions have no policy authority. `*` matches zero or more characters, including slashes; `?` matches one character. Other characters are literal, and `**` has no special meaning. A wildcard applies to **future tools** matching that selector too. Within a scope the **last matching selector wins**, replacing the entire earlier policy; exact names do not outrank later wildcards.

User settings form the base policy, falling back to ask. Workspace and workspace-folder settings are independent restriction layers: the combined decision uses **deny > ask > allow**. A workspace allow cannot relax a user ask or deny. Unmatched restriction selectors add no restriction. Invalid configuration disables tools and shows its source/location while ordinary chat remains available.

Structured argument rules use explicit JSON Pointers. All predicates in one rule must match, and the last matching rule wins:

```json
{
  "aigent.permission": {
    "*": "ask",
    "@builtin/read": {
      "default": "ask",
      "rules": [
        { "arguments": { "/path": { "glob": "docs/*" } }, "action": "allow" },
        { "arguments": { "/path": { "glob": "*.env*" } }, "action": "deny" },
        { "arguments": { "/path": { "glob": "*.env.example" } }, "action": "allow" }
      ]
    },
    "github/create_issue": {
      "default": "ask",
      "rules": [
        {
          "arguments": { "/owner": { "equals": "my-team" }, "/repo": { "equals": "sandbox" } },
          "action": "allow"
        }
      ]
    }
  }
}
```

Pointers support `~0` for `~`, `~1` for `/`, and explicit array indexes such as `/items/0/name`. Unsafe prototype traversal and malformed pointers are rejected. `glob` matches strings only; `equals` compares JSON scalars with their exact types. Missing values and type mismatches never match. Policies require a default action and nonempty argument maps, reject unknown fields, and have bounded size and matching work.

Approval cards appear outside collapsed tool details with the original identity, arguments, and policy trace. **Allow once** authorizes that request. **Allow matching calls for this chat** creates an in-memory grant for the same tool and exact canonical JSON arguments: object key order is ignored, array order and scalar types are preserved. Grants are also bound to the workspace, server configuration, and input schema. They survive MCP reconnection between turns and switching chats, and clear on reload, chat deletion, configuration changes, or revocation. Forks inherit history without authorization. Run **Aigent: Review and Revoke Chat Permissions**, or use the Settings button, to inspect and revoke grants. **Reject** declines one call without editing policy.

The approval selector beside Send offers **Normal**, **Auto**, and **ALWAYS**. In every mode, the read-only built-in file tools (`read`, `grep`, `find`, `ls`) run without prompting when the only applicable `ask` comes from a bare `"ask"` policy or a `*` selector; their traces show `read-only` authorization. A specific selector such as `"@builtin/read": "ask"` restores prompting, and denies still apply. MCP tools never qualify, because their read-only behavior cannot be verified. Normal prompts for other eligible tool-policy asks. Always satisfies those asks. Auto asks a reviewer model to assess risk in the context of the user's requests and return only `{ "risk": "low" | "med" | "high" }`. Normal supporting steps, such as `pwd`, listing project files, and searching or reading code, do not need to be explicitly requested. The prompt incorporates user intent and restrictions into the risk rating, including rating actions that conflict with explicit restrictions or have effects beyond the task at least medium risk. Auto approves `risk: "low"`; by default medium/high risk, missing configuration, refusals, invalid responses, timeouts, and other failures fall back to a manual approval card. Cards show the risk rating or an explanation that risk is unavailable. Explicit denies, invalid arguments, Workspace Trust, server acceptance, and repeat intervention still apply in every mode. Existing exact user grants also continue to apply. Only a user-level `aigent.permissionMode` can choose a default; workspace settings cannot enable Auto or Always. Selecting Normal or Auto also saves that user setting for new chats and extension reloads. Selecting ALWAYS applies only to the current open chat and leaves the saved default unchanged. Other open chats retain their current modes; after a reload, chats use the saved default. Changing one chat's mode or revoking its grants leaves other chats' approvals and reviews intact. Auto and Always decisions are recorded distinctly in tool history; reviewer assessments and fallback errors are saved with the tool call.

Configure **Auto approval reviewer** in Settings: set one reviewer model and endpoint independently of the active chat. Blank model/endpoint fields and the `inherit` API format use the configured default profile, so switching a chat's profile does not change reviewer routing. Optionally set `aigent.reviewerReasoningEffort` (sent as-is, such as `low` or `high`; blank omits reasoning parameters and uses the provider default) and `aigent.reviewerTimeoutSeconds` (default 30, range 1–300). Set `aigent.reviewerPromptRisk` to choose which ratings prompt you: `medium` (default) prompts for medium and high risk, while `high` also auto-approves medium-risk calls and prompts only for high risk. Reviewer failures always prompt. Project overrides of reviewer settings and routing are ignored. All reviewer settings are saved globally. The reviewer endpoint/model must support strict JSON Schema outputs using Responses or Chat Completions. Unsupported endpoints fall back to manual approval without silently weakening the schema requirement. To make Auto the default for new chats, select **Auto** beside Send or set `"aigent.permissionMode": "auto"` in user settings.

Use **Set reviewer API key** in Settings or **Aigent: Set Reviewer API Key** to store a separate credential in SecretStorage. Without a separate key, the default profile's API key is reused only for the exact same normalized endpoint; another endpoint receives no profile credential. Local endpoints may work without a key. Auto sends the conversation's ordered user request texts (with image counts, not image contents), workspace path, tool identity, description, input schema, exact arguments, and available host-supplied execution context to the reviewer. It does not send resolved MCP configuration credentials, assistant messages, or tool results. Requests exceeding the reviewer context bound require manual approval rather than silently truncating the evidence. Review calls incur their own provider usage, which is not included in the chat's token meters. Structured output validation checks the response format; the model's contextual risk judgment can still be wrong.

Three consecutive attempts with the same server, tool, and canonical arguments within a turn trigger **Continue once** or **Stop turn** before a third dispatch, including denied, rejected, and failed executions. Continue satisfies only the repeat guard, so tool permissions still apply. Always and exact grants cannot bypass intervention. Different calls, a new turn, or explicit continuation reset the counter. The model-request iteration limit remains independent.

Approval time is shown separately from execution time. Stop cancels the selected chat's pending waits and queued calls immediately; execution timeouts begin at dispatch. Hiding the sidebar or switching chats leaves pending requests waiting. A notification can reopen the sidebar at the chat that needs approval. Reloaded approval history cannot execute a tool, and interrupted calls retain paired replay outputs. Calls are never automatically retried after a timeout or transport error.

Argument rules match the actual request strings without environment, home, workspace, or secret interpolation. They do not establish filesystem or shell confinement. Built-in file tools independently confine paths to the first workspace folder; Bash commands and MCP server implementations can have effects beyond their arguments. Tool approval authorizes one request, while startup acceptance separately trusts each configured MCP executable or endpoint. It cannot pin executable contents, upstream packages, or remote implementations. Servers whose policies provably deny all tools are skipped as an optimization. Disable a server to prohibit startup independently of tool policy.

Default approval displays redact recognized sensitive argument keys, with deliberate inspection available. Detection is incomplete: tool arguments, including secrets supplied by a model or user, remain in the same local chat/replay storage as before. Use credential placeholders for server configuration; resolved server credentials are never included in approval messages.

## Chat, images, history, and forks

- Multiple chats can generate at the same time. Use the **Chat history** pane above the conversation to switch while replies continue in the background. Chat labels show **Running**, **Needs approval**, and **Unread**. Selecting a chat clears its unread indicator and leaves the pane expanded. Each chat retains its own text and image draft when switching; drafts also restore when the webview is recreated.
- Click the **Chat** pane header to collapse or expand the conversation and composer independently of history. Its header keeps running and pending approval status visible while collapsed, and its expanded state is remembered. Selecting a chat from history or starting a new chat expands it.
- Replies stream into the sidebar. **Stop** cancels only the selected chat's current model request or tool call. Each chat allows one active turn at a time. Interrupted tool calls have paired output records so future turns can safely replay their context. Completed tool effects cannot be undone by Stop.
- Assistant responses and thinking support Markdown: headings, bold/italic, strikethrough, lists, quotes, inline and fenced code, tables, and links. Formatting updates while streaming and applies to saved chats. HTTP, HTTPS, and email links open through VS Code when clicked. Markdown images appear as links rather than loading remote images automatically. Raw HTML is displayed as text. User messages and tool arguments/results retain their plain-text formatting.
- Attach PNG, JPEG, WebP, or GIF files using **＋ → Attach image…**, paste them into the composer, or drop them on it. Up to 10 images, 20 MB each and 50 MB total, are allowed per user message. The model must support image inputs.
- **＋ → Reference active file** inserts the path of the file in the editor at the composer's cursor, such as `` `src/agent.ts` ``. Files in the workspace use a workspace-relative path; others use an absolute path. If lines are selected, the reference links to the first line and names the range, such as `` `src/agent.ts:42` (lines 42-51) ``. Unsaved files can't be referenced. The model receives only the path and reads the file with its tools if it needs to.
- Thinking and tool details are collapsed by default. Expand a disclosure to inspect reasoning text or summaries, tool arguments, output, and status.
- Above the composer, **Context** on the left shows the latest reported request's input tokens, including cached input, history, instructions, and tools. It shows a dash until an input count is available. New messages and tool results are reflected after the next API report. Set **Maximum context (tokens)** to add a fraction and percentage; output and reasoning also need space within that window. **Usage** on the right shows cumulative usage totals and cached input. Both displays abbreviate thousands as `k` and millions as `M`, with exact counts in tooltips. Counts update after each API report; there is no live estimate. Cached tokens are a subset of input. Providers that omit usage cannot be counted.
- The **Chat history** pane has search, running chats, and saved chats in its own scrollable list. Click its chevron header to collapse or expand it; the pane remembers your choice and keeps running and approval counts visible while collapsed. Rename or close the selected chat beside its title, or delete saved chats from the list. Stop a running chat before deleting it; idle chats can be deleted while other chats run. Sessions save automatically, and the last selected chat restores after restarting VS Code. Extension shutdown stops all active runs and saves their interrupted history.
- **Fork & edit** on any earlier user message creates an independent chat with the history **before** that message. The selected text and images are prefilled as an editable draft. Edit and send to take the conversation in a new direction. The original remains available. Fork token totals include the retained shared history; copying a chat makes no API request.

Chats are local JSON files under the extension's `globalStorageUri/sessions` directory. They contain messages, images, tool outputs, API usage, and replay context, including opaque encrypted reasoning when supplied by the provider. Chat files themselves are not encrypted by the extension. API keys and named MCP secrets are stored separately in VS Code SecretStorage. Requests in Responses mode use `store: false`; the conversation is replayed from local state. Saved-chat writes use queued atomic file replacement. Invalid session files remain on disk for recovery.

Settings and credentials are shared across chats. Stop all running chats before editing them in Aigent. Each running chat has independent MCP connections, which can launch separate stdio server processes. All chats use the same workspace, so concurrent tools can still access or change the same files. Provider capacity and rate limits determine how many model requests can make progress simultaneously.

## Validation

`npm test` covers SSE parsing, both API adapters, agent iteration and cancellation, valid tool-output replay, image validation, atomic session persistence and restart recovery, branching, real MCP transports, and webview interactions. API tests use mocked responses and do not spend API credits. A paid live-model test still requires your configured endpoint and key.

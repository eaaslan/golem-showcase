# Golem: a multi-agent video studio run on Claude Code

Golem runs several faceless video channels (Turkish, English and Spanish). It goes from topic to published video: AI agents write and review the scripts, draw every frame **in code**, render, measure the result, review it again, and publish only what a human approved.

I don't write the code by hand. I design the system and the rules, write specs, and review. Claude Code agents implement and operate it. **Gates, hooks, measured evidence and tests keep the agents honest.**

**▶ [Watch the 2-minute demo](media/golem-demo.mp4)**

[![2-minute demo: the studio, its gates, the policy hook, two-machine sync](media/demo-poster.jpg)](media/golem-demo.mp4)

![Frames of a published Meğer short, every frame drawn in code](media/meger-penny.jpg)
*12 frames of a published Turkish short (Meğer: "Can a coin dropped from a skyscraper kill?"). Every frame is drawn in code. This sheet is the proof sheet `verify-render` writes for the reviewers.*

> This is a showcase. The studio repo is private, since it holds accounts, tokens and unreleased work. The files in [`examples/`](examples/) are sanitized excerpts of the real code.

| | |
|---|---|
| Running since | October 2026 · 500+ commits · 8 projects / channels |
| Stack | Node.js (ESM), Canvas / SVG / three.js, ffmpeg, Python (TTS, painting engine) |
| AI | Claude Code (Opus orchestrator, Sonnet and Haiku subagents), MCP, local models (Ollama, ComfyUI, Kokoro TTS) |
| Integrations | YouTube, Instagram, Facebook and TikTok APIs, ElevenLabs |
| Machines | a Mac and a Windows PC kept in sync, plus a phone over Tailscale |

---

## What it does

```mermaid
flowchart TB
  subgraph W["1 · Write"]
    direction LR
    idea[Topic] --> brief[Brief + hooks] --> judge{{hook-judge<br/>blind ranking}} --> script[Script table] --> doctor{{script-doctor<br/>≤2 rounds}} --> G1[/"GATE script<br/>(human)"/]
  end
  subgraph M["2 · Make"]
    direction LR
    facts{{fact-checker}} --> G2[/"GATE claims"/] --> stills[Key frames<br/>drawn in code] --> critic1{{critic}} --> G3[/"GATE stills<br/>(human)"/] --> voice[Voice takes] --> G4[/"GATE voice<br/>(human)"/]
  end
  subgraph S["3 · Ship"]
    direction LR
    render[Full render] --> verify[verify-render<br/>measured proof] --> reviews{{critic + motion-critic<br/>+ viewer, in parallel}}
    reviews -- FIX --> render
    reviews -- SHOW --> G5[/"GATE render<br/>(human)"/] --> meta{{metadata-writer}} --> panel[Publishing panel] -- "approved posts,<br/>at slots" --> platforms[(YouTube · Instagram<br/>TikTok · Facebook)]
  end
  W --> M --> S
```

All visuals are drawn in code (Canvas, SVG, three.js). Paid image and video generation is switched off by policy. The voice is ElevenLabs or a free local TTS.

---

## Architecture

### 1. Orchestrator and specialist agents

One main Claude Code session (Opus) makes the decisions and hands out work. Specialists live in `.claude/agents/*.md`. Each file names the agent's model and the tools it may use. Agents write only their own report file. They cannot record gates, publish, or spend money.

| Agent | Model | Job | Pattern |
|---|---|---|---|
| main session | Opus | ideas, scripts, visual direction, decisions | orchestrator |
| `script-doctor` | Sonnet | scores a script against the series rubric, notes only | evaluator–optimizer |
| `fact-checker` | Sonnet | checks every claim against sources | gate |
| `critic` | Sonnet | fresh-eyes check of stills and renders against the series bible | parallel review |
| `motion-critic` | Sonnet | judges *how things move* from full-frame-rate strips (easing, weight, stutter) | parallel review |
| `viewer` | Sonnet | cold viewer: would I stop scrolling, do I understand, does it match the references? → `SHOW / FIX / KILL` | parallel review + gate |
| `hook-judge` | Sonnet | ranks our openings **blind**, mixed with openings of real top videos | blind evaluation |
| `metadata-writer` | Haiku | titles, descriptions, tags in TR/EN | routing to a cheap model |
| `render-runner` | Haiku | runs render and mux commands, watches for errors | worker |
| `coder` | Sonnet | implements a spec from the main session, runs the tests, reports the diff | worker |

Model routing is a cost decision. Creative judgement stays on the strongest model, and mechanical work goes to cheaper ones.

### 2. Gates the agents cannot skip

Every video has a job card. Gate order lives per project in [`registry.json`](examples/registry.json): `script → claims → stills → voice → render → delivered`. The job card changes **only** through the [`job.mjs`](examples/scripts/job.mjs) CLI.

- A gate is recorded only after a human approval, and the approver's own words go into the note.
- Reopening a gate reopens every gate after it.
- The **render gate refuses** to close until it has all three:
  - a passing `verify-render` proof, which measures the file: duration, loudness around −14 LUFS, black stretches, frozen picture, plus contact sheets
  - a motion review
  - a `SHOW` from the viewer agent
- **Autofix** after a render is allowed only when a human turned the job's flag on, and at most twice per round.

### 3. Policy enforced in code, not in prompts

[`policy.mjs`](examples/hooks/policy.mjs) is a Claude Code **PreToolUse hook**. It runs before every shell command, file edit and paid-generation tool call. Subagent calls carry an agent id; the main session's calls don't. The hook uses that difference to decide:

| Decision | When |
|---|---|
| **deny** | a subagent tries to publish, drive the browser, call a paid generation API, edit a job card by hand, record a gate, or touch the autofix flag |
| **deny** | anyone starts a full render while the job's stills gate is not approved |
| **ask** | the main session calls a paid image or video API (a human permission prompt) |
| **allow** | the main session uploads after the human said "upload" |

The written rules ([`00-studio-policy.md`](examples/rules/00-studio-policy.md)) mark which rule is enforced by which hook.

### 4. Human-in-the-loop without being pinged all day

Things that need a human go to an **approval queue** in the publishing panel: voice takes, finished renders, fix decisions. The session calls `queue.js wait` in the background and resumes when I answer from the panel, often from my phone. I review in two fixed slots a day instead of answering questions one at a time.

**Autopilot lanes** produce without asking at all: topic, hook test, script, look test, render, three reviewers, fixes. Only videos that got a `SHOW` reach me. One **full-auto** lane goes further, under hard conditions:
- three review rounds, with every raised fix done
- a passing measurement
- a final `SHOW`

When all of these hold, it records the render gate, delivers, and schedules the post itself. A video that can't get there is parked, never published.

Every time I reject a video the viewer agent had passed, a line is added to a `viewer-lessons` file that the viewer reads next time. The evaluator learns from my disagreements.

### 5. Publishing panel and growth loop

A Node app (`localhost:4321`, also reachable from my phone) handles the publishing side:

- **Today:** what to make today, the approval queue, revision notes, an idea box.
- **Auto-publish:** posts I approved go out at time slots per channel and platform, through the official YouTube, Meta and TikTok APIs. Tokens stay outside the agent context.
- **Growth engine:**
  - Every night it scans competitor channels for outlier videos and builds a Reddit digest.
  - On Monday it writes a report that proposes three experiments.
  - Posts that apply an experiment are tagged, and on Friday the result is measured.
  - Only I accept or reject an experiment.
- **Editor:** a CapCut-style timeline editor for hand fixes on any video. Its output goes through the same verify-and-deliver path.

### 6. Two machines, one studio

```mermaid
flowchart LR
  subgraph Mac
    A[Claude sessions] --> AF[(sessions-mac.json<br/>mac.jsonl)]
  end
  subgraph Windows PC
    B[Claude sessions] --> BF[(sessions-pc.json<br/>pc.jsonl)]
  end
  AF <-- "sync.mjs every 10 min:<br/>commit → rebase → push" --> GH[(GitHub, private)]
  BF <--> GH
```

- **[`sync.mjs`](examples/scripts/sync.mjs)** runs as a daemon every 10 minutes and at every session start and end. Each run commits, rebases onto the other machine's work, and pushes. It also:
  - keeps a pid-checked lock and clears dead locks and stale `index.lock` files itself
  - leaves bulk render output (150+ files and 150+ MB in one folder) out of commits, after a 2 GB push once jammed the queue
  - merges the shared memory and status logs with `merge=union`
  - sends a desktop alert after 30 minutes of failing
- **[`bus.mjs`](examples/scripts/bus.mjs)** lets sessions see each other and leave messages, across both machines. Each machine writes **only its own files**. With a single writer per file, git conflicts can't happen. A hook injects new messages into the receiving session on its next prompt. It also blocks the same topic from being produced for two channels.
- **Remote control:** a private Tailscale network connects both machines and the phone. A sessions dashboard shows every Claude session on both machines on one page; from it I can read a screen, type, or press Esc, Enter or Ctrl+C.

### 7. Keeping context clean

- Every job has a `WORKLOG.md` that is **rewritten, never appended**, at the end of each session. A pre-compact hook pins the active job, and after compaction the worklog comes back automatically.
- Code work goes to the `coder` subagent, so the orchestrator's context stays on decisions.
- `CLAUDE.md` is a router: a trigger table maps what I say ("render it", "upload", "new episode") to the right skill.

---

## Problems this design solved

| Problem | Fix |
|---|---|
| Agents approving their own work | gates are recorded by a CLI that agents can't reach (hook-enforced), with the human's words as the note |
| "Render finished" ≠ "video is good" | measured proof (`verify-render`), blind and cold-viewer review agents, render gate refuses without them |
| Reviewers drift from my taste | rejections of viewer-approved videos become lessons the viewer reads |
| Two computers, one repo | single-writer files, union merges, lock health checks, bulk-output guard |
| Cost | visuals in code, paid generation off by policy, model routing, free local TTS and models |
| Same topic made twice | topic check on the session bus before any new script |

## Agentic patterns, mapped

| Pattern ([Anthropic, *Building effective agents*](https://www.anthropic.com/engineering/building-effective-agents)) | Where it lives here |
|---|---|
| Prompt chaining + gates | the episode pipeline and its human gates |
| Routing | model routing (Opus / Sonnet / Haiku), trigger table in `CLAUDE.md` |
| Parallelization: sectioning | critic + motion-critic + viewer review the same render at once |
| Parallelization: voting / blind | hook-judge ranks our openings mixed with real ones |
| Orchestrator–workers | main session + subagents; research skill that fans out researchers |
| Evaluator–optimizer | script-doctor rounds; render fix loop (max 2) |
| Autonomous agent | autopilot lanes, stopping on a viewer `SHOW` |
| Guardrails / human-in-the-loop | PreToolUse policy hook, approval queue |

---

## Related: Planner ([eaaslan/planner-engine](https://github.com/eaaslan/planner-engine))

A personal planning engine built the same way, in two days. The code is public:
- **event-sourced:** append-only JSONL per device, synced through git without conflicts
- a **deterministic** day scheduler as a pure function, with 68 tests
- an **MCP server** with 25 tools, so any Claude session can run my day in plain language
- a Chrome focus-shield extension, and a phone PWA with a calendar feed

The LLM only turns fuzzy input into numbers; the rules and the plan stay deterministic.

## Contact

Enes Alp Aslan · AI / Backend Engineer (agentic systems) · open to work

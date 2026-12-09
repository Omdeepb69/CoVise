# Challenges and interview mode

Two ways to practise system design on a running system: **challenges** grade your design
automatically, and **interview mode** has an AI agent interview you about one.

## Challenges

A challenge has four parts:
- a situation;
- a goal measured under real load, sometimes while something breaks;
- a starting design that does not meet the goal yet;
- hints, which point at a concept rather than the answer.

You change the design until grading passes.

| Challenge | The situation | What is measured |
| --- | --- | --- |
| `front-door` | A partner sends 150 requests per second from one server, and gets errors. | Under 1% errors and p95 under 300 ms through the gateway, with its rate limit still on. |
| `lose-a-replica` | One instance of the API crashes for 15 seconds at 40 requests per second. | Under 2% errors before, during and after the crash. |
| `slow-partner` | A third-party service becomes 3 seconds slower. | Your own pages keep p95 under 300 ms; calls that need the third party fail within 1.5 s rather than hang. |

Every challenge is checked both ways on a real stack (`npm run e2e:challenges`): its starter
must fail, and a known solution must pass. Results from the runs that set the thresholds:

| Challenge | Starter | Solution |
| --- | --- | --- |
| `front-door` | 32% errors (the gateway's 429s) | 0% errors |
| `lose-a-replica` | 100% errors during the crash | 0.0% and 0.2% errors in two runs |
| `slow-partner` | the third-party route's p95 was 5001 ms | 1011 ms |

### In VS Code

- **Covise: Start a Challenge** writes the starting design. It never replaces a design: in a
  folder that already has one, it asks for an empty folder.
- Generate and run the design, then **Covise: Grade a Challenge**. Grading takes about a minute,
  and the result appears in the Covise output channel.
- **Covise: Show a Challenge Hint** shows the next hint.

### From an AI agent (MCP)

| Tool | Does |
| --- | --- |
| `list_challenges` | Lists the challenges. |
| `start_challenge` | Writes the starting design, only into a project with no design yet. |
| `challenge_hint` | Gives hints one at a time. |
| `grade_challenge` | Grades the design in the background. Poll `load_status` for the result. |

Results are saved in `.covise/challenges/`.

### How grading works

- Each phase is one load step at the challenge's rate, using the challenge's own request mix.
- A phase's fault is injected when its measurement starts, so the moment of failure counts. It
  is taken back when the phase ends, also if the run is stopped.
- A target can apply to the whole mix or to one request.
- Rules stop a design from passing by switching a protection off. For example, the gateway's
  rate limit must stay on in `front-door`.

## Interview mode (MCP)

Start the `interview` prompt from your MCP client: in Claude Code, `/mcp__covise__interview`.
You can pass one of these questions:
- `url-shortener`
- `notifications`
- `checkout`
- `news-feed`

The agent then plays the interviewer:
1. It asks the question, and gives you the numbers (traffic, latency targets) when you ask.
2. You design on the canvas.
3. It calls `interview_review` to see what the design covers, and asks about the gaps without
   naming the answer.
4. It probes the running system with `estimate_capacity`, `load_test` and `inject_fault`.
5. At the end it gives a short debrief.

`interview_review` scores the design against the question's rubric, item by item, with the
evidence from the diagram. For example: "one replica: api", or "called on the request path:
api → mail". The rubric covers things like redundancy, caching, queues for slow work, outbox
delivery, and timeouts with circuit breakers on third parties.

The rubric's verdicts are tested: for each question, a good design meets every item and a
naive one misses most. How well the agent conducts the interview depends on the agent and
cannot be tested automatically.

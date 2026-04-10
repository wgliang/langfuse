/**
 * ES Performance Benchmark — Realistic AI Coding Session Scenario
 *
 * Simulates a real-world AI coding assistant (like Langfuse monitoring a
 * CodeBuddy / Cursor / Copilot-style product) with:
 *
 *   - 50 users, each having multiple coding sessions
 *   - Each session = 100-150 multi-turn conversation rounds
 *   - Each turn generates:
 *       1 GENERATION observation (LLM call with full messages array)
 *       0-3 tool-call SPAN observations (file read/write/search)
 *       0-1 SCORE (user feedback / auto-eval)
 *   - Realistic input: system prompt (~2KB) + conversation history (grows per turn)
 *   - Realistic output: code blocks, explanations, tool calls
 *   - Total: ~200 traces, ~25K observations, ~5K scores
 *
 * Measures performance with realistic document sizes (5-50KB per observation).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@elastic/elasticsearch";

const ES_URL = "http://localhost:9200";
const PREFIX = "coding_bench_";
const PROJECT_ID = "proj-coding-001";
const INDEX = {
  traces: `${PREFIX}traces`,
  observations: `${PREFIX}observations`,
  scores: `${PREFIX}scores`,
};

let client: Client;

function timer() {
  const start = performance.now();
  return () => Math.round(performance.now() - start);
}

// ---------------------------------------------------------------------------
// Realistic content generators
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are an AI coding assistant, powered by a large language model.
You are pair programming with a USER to solve their coding task.
Your main goal is to follow the USER's instructions at each message.

## Tools Available
- read_file: Read a file from the filesystem
- write_to_file: Write content to a file
- replace_in_file: Replace text in a file
- search_content: Search for patterns in files
- execute_command: Run shell commands
- codebase_search: Semantic code search

## Communication
- Be concise and direct
- Use backticks for code references
- Never output code to the USER unless requested, use edit tools instead

## Rules
- Add all necessary imports and dependencies
- Follow existing code patterns
- Write tests for new functionality`;

const CODE_SNIPPETS = [
  `export class UserService {
  private readonly db: Database;
  constructor(db: Database) { this.db = db; }
  async findById(id: string): Promise<User | null> {
    const row = await this.db.query('SELECT * FROM users WHERE id = $1', [id]);
    return row ? this.mapToUser(row) : null;
  }
  async create(data: CreateUserInput): Promise<User> {
    const result = await this.db.query(
      'INSERT INTO users (name, email, role) VALUES ($1, $2, $3) RETURNING *',
      [data.name, data.email, data.role ?? 'user']
    );
    return this.mapToUser(result);
  }
  private mapToUser(row: any): User {
    return { id: row.id, name: row.name, email: row.email, role: row.role, createdAt: new Date(row.created_at) };
  }
}`,
  `import { describe, it, expect, beforeEach } from 'vitest';
import { UserService } from './user-service';
import { createTestDb } from '../test-utils';

describe('UserService', () => {
  let service: UserService;
  let db: Database;
  beforeEach(async () => {
    db = await createTestDb();
    service = new UserService(db);
  });
  it('should create a user', async () => {
    const user = await service.create({ name: 'Alice', email: 'alice@test.com' });
    expect(user.id).toBeDefined();
    expect(user.name).toBe('Alice');
    expect(user.role).toBe('user');
  });
  it('should find user by id', async () => {
    const created = await service.create({ name: 'Bob', email: 'bob@test.com' });
    const found = await service.findById(created.id);
    expect(found).toEqual(created);
  });
  it('should return null for unknown id', async () => {
    const found = await service.findById('nonexistent');
    expect(found).toBeNull();
  });
});`,
  `async function handleWebhook(req: Request): Promise<Response> {
  const signature = req.headers.get('x-webhook-signature');
  if (!signature || !verifySignature(signature, await req.text())) {
    return new Response('Unauthorized', { status: 401 });
  }
  const event = JSON.parse(await req.text());
  switch (event.type) {
    case 'payment.completed':
      await processPayment(event.data);
      break;
    case 'subscription.cancelled':
      await cancelSubscription(event.data);
      break;
    default:
      logger.warn('Unknown event type', { type: event.type });
  }
  return new Response('OK', { status: 200 });
}`,
  `import React, { useState, useEffect, useCallback } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { DataTable } from '@/components/ui/data-table';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';

export function ProjectDashboard({ projectId }: { projectId: string }) {
  const [filter, setFilter] = useState<FilterState>({});
  const { data, isLoading, refetch } = useQuery({
    queryKey: ['project', projectId, filter],
    queryFn: () => fetchProjectData(projectId, filter),
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteItem(projectId, id),
    onSuccess: () => { toast.success('Deleted'); refetch(); },
  });
  if (isLoading) return <Skeleton />;
  return (
    <div className="space-y-4">
      <FilterBar value={filter} onChange={setFilter} />
      <DataTable columns={columns} data={data?.items ?? []}
        onDelete={(row) => deleteMutation.mutate(row.id)} />
      <Pagination total={data?.total ?? 0} />
    </div>
  );
}`,
  `-- Migration: Add analytics tables
CREATE TABLE IF NOT EXISTS analytics_events (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
    project_id UUID NOT NULL REFERENCES projects(id),
    event_type VARCHAR(100) NOT NULL,
    properties JSONB DEFAULT '{}',
    user_id UUID REFERENCES users(id),
    session_id VARCHAR(255),
    timestamp TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_analytics_events_project ON analytics_events(project_id, timestamp);
CREATE INDEX idx_analytics_events_type ON analytics_events(event_type, timestamp);
CREATE INDEX idx_analytics_events_user ON analytics_events(user_id) WHERE user_id IS NOT NULL;`,
];

const USER_MESSAGES = [
  "帮我实现一个用户认证模块，支持 JWT 和 OAuth2",
  "这个函数有 bug，当输入为空数组时会抛出异常，请修复",
  "请为这个 API 添加分页功能，支持 cursor-based pagination",
  "帮我重构这段代码，抽取公共逻辑到一个 utils 文件",
  "写一个 React 组件实现文件上传，支持拖拽和进度条",
  "请添加单元测试，覆盖边界情况",
  "这个 SQL 查询太慢了，帮我优化一下",
  "帮我实现 WebSocket 实时通知功能",
  "请检查这段代码的安全性，是否有 SQL 注入风险",
  "帮我配置 CI/CD pipeline，使用 GitHub Actions",
  "实现一个缓存层，使用 Redis 做 LRU 缓存",
  "帮我处理这个 TypeScript 类型错误",
  "请将这个模块从 CommonJS 迁移到 ESM",
  "帮我实现一个 rate limiter middleware",
  "优化这个 React 组件的性能，减少不必要的重渲染",
  "请为 API 添加 OpenAPI/Swagger 文档",
  "帮我实现数据库 migration 脚本",
  "这个 Docker 构建太慢了，帮我优化 Dockerfile",
  "请实现一个重试机制，支持指数退避",
  "帮我设计一个事件系统，支持发布订阅模式",
];

const TOOL_NAMES = ["read_file", "write_to_file", "replace_in_file", "search_content", "execute_command", "codebase_search"];
const FILE_PATHS = [
  "src/server/auth/jwt.ts", "src/server/auth/oauth.ts", "src/server/middleware/rate-limiter.ts",
  "src/server/api/users.ts", "src/server/api/projects.ts", "src/server/db/migrations/001.ts",
  "src/components/FileUpload.tsx", "src/components/Dashboard.tsx", "src/hooks/useWebSocket.ts",
  "src/utils/cache.ts", "src/utils/retry.ts", "tests/auth.test.ts", "tests/api.test.ts",
  "package.json", "tsconfig.json", "Dockerfile", ".github/workflows/ci.yml",
];
const MODELS = ["claude-sonnet-4-20250514", "gpt-4o-2024-11-20", "claude-3-5-sonnet-20241022", "deepseek-coder-v2", "gpt-4-turbo-2024-04-09"];
const SCORE_NAMES = ["user_feedback", "code_quality", "task_completion", "response_time_rating", "helpfulness"];
const ENVIRONMENTS = ["production", "staging", "canary"];

function randomItem<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

// Build a growing conversation history for multi-turn
function buildConversationMessages(turnIndex: number, sessionTurns: Array<{ user: string; assistant: string }>): string {
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: SYSTEM_PROMPT },
  ];
  // Include last N turns as context (sliding window, max 20 to simulate real token limit)
  const windowStart = Math.max(0, sessionTurns.length - 20);
  for (let i = windowStart; i < sessionTurns.length; i++) {
    messages.push({ role: "user", content: sessionTurns[i].user });
    messages.push({ role: "assistant", content: sessionTurns[i].assistant });
  }
  // Current user message
  messages.push({ role: "user", content: USER_MESSAGES[turnIndex % USER_MESSAGES.length] + `\n\n// Context: Turn ${turnIndex + 1}, working on ${randomItem(FILE_PATHS)}` });
  return JSON.stringify(messages);
}

function buildAssistantResponse(turnIndex: number): string {
  const codeSnippet = CODE_SNIPPETS[turnIndex % CODE_SNIPPETS.length];
  const explanation = `I'll help you with that. Let me analyze the codebase first and then implement the changes.\n\n`;
  const toolCalls = `I'll use the following approach:\n1. First, read the existing file to understand the current structure\n2. Then modify the code to add the requested functionality\n3. Finally, add tests to verify the changes\n\nHere's the implementation:\n\n\`\`\`typescript\n${codeSnippet}\n\`\`\`\n\n`;
  const notes = `Key changes:\n- Added proper error handling for edge cases\n- Used parameterized queries to prevent SQL injection\n- Added TypeScript types for better type safety\n- Followed existing code patterns in the project\n\nWould you like me to also add integration tests for this?`;
  return explanation + toolCalls + notes;
}

// ---------------------------------------------------------------------------
// Data Generation
// ---------------------------------------------------------------------------
const NUM_USERS = 50;
const SESSIONS_PER_USER = 4;   // 200 sessions total
const TURNS_PER_SESSION_MIN = 100;
const TURNS_PER_SESSION_MAX = 150;

interface GeneratedData {
  traces: any[];
  observations: any[];
  scores: any[];
}

function generateAllData(): GeneratedData {
  const traces: any[] = [];
  const observations: any[] = [];
  const scores: any[] = [];

  let traceIdx = 0;
  let obsIdx = 0;
  let scoreIdx = 0;

  for (let u = 0; u < NUM_USERS; u++) {
    const userId = `user-dev-${u}`;

    for (let s = 0; s < SESSIONS_PER_USER; s++) {
      const sessionId = `session-${u}-${s}`;
      const numTurns = TURNS_PER_SESSION_MIN + Math.floor(Math.random() * (TURNS_PER_SESSION_MAX - TURNS_PER_SESSION_MIN));
      const sessionStart = new Date(Date.now() - Math.random() * 30 * 86400_000);
      const model = randomItem(MODELS);
      const env = randomItem(ENVIRONMENTS);

      // One trace per session
      const traceId = `trace-${traceIdx}`;
      const sessionTurns: Array<{ user: string; assistant: string }> = [];

      let sessionTotalTokens = 0;
      let sessionTotalCost = 0;
      let sessionObsCount = 0;

      for (let t = 0; t < numTurns; t++) {
        const turnStart = new Date(sessionStart.getTime() + t * 30_000); // ~30s per turn
        const turnEnd = new Date(turnStart.getTime() + 2000 + Math.random() * 8000); // 2-10s response

        const userMsg = USER_MESSAGES[t % USER_MESSAGES.length] + ` (turn ${t + 1})`;
        const assistantMsg = buildAssistantResponse(t);
        sessionTurns.push({ user: userMsg, assistant: assistantMsg });

        const input = buildConversationMessages(t, sessionTurns.slice(0, -1));
        const output = JSON.stringify({ role: "assistant", content: assistantMsg });

        // Token counts based on message length
        const inputTokens = Math.floor(input.length / 4);
        const outputTokens = Math.floor(output.length / 4);
        const totalTokens = inputTokens + outputTokens;
        const costPerToken = model.includes("gpt-4") ? 0.00003 : model.includes("claude") ? 0.000015 : 0.000002;
        const cost = totalTokens * costPerToken;

        sessionTotalTokens += totalTokens;
        sessionTotalCost += cost;
        sessionObsCount++;

        // GENERATION observation (main LLM call)
        observations.push({
          _id: `${PROJECT_ID}_obs-${obsIdx}`,
          id: `obs-${obsIdx}`,
          trace_id: traceId,
          project_id: PROJECT_ID,
          type: "GENERATION",
          name: `${model}-turn-${t + 1}`,
          level: "DEFAULT",
          environment: env,
          provided_model_name: model,
          internal_model_id: model,
          model_parameters: JSON.stringify({ temperature: 0.7, max_tokens: 4096, top_p: 1 }),
          total_cost: cost,
          usage_details: { total: totalTokens, prompt: inputTokens, completion: outputTokens },
          cost_details: { total: cost, input: inputTokens * costPerToken, output: outputTokens * costPerToken },
          provided_usage_details: { total: totalTokens, prompt: inputTokens, completion: outputTokens },
          provided_cost_details: {},
          input: input,
          output: output,
          metadata: { turn: String(t + 1), session_turns: String(numTurns), model_version: model },
          is_deleted: 0,
          start_time: turnStart.toISOString(),
          end_time: turnEnd.toISOString(),
          completion_start_time: new Date(turnStart.getTime() + 500).toISOString(),
          created_at: turnEnd.toISOString(),
          updated_at: turnEnd.toISOString(),
          event_ts: turnEnd.toISOString(),
        });
        obsIdx++;

        // Tool call SPANs (0-3 per turn)
        const numToolCalls = Math.floor(Math.random() * 4);
        for (let tc = 0; tc < numToolCalls; tc++) {
          const toolName = randomItem(TOOL_NAMES);
          const filePath = randomItem(FILE_PATHS);
          const toolStart = new Date(turnEnd.getTime() + tc * 500);
          const toolEnd = new Date(toolStart.getTime() + 100 + Math.random() * 2000);
          sessionObsCount++;

          observations.push({
            _id: `${PROJECT_ID}_obs-${obsIdx}`,
            id: `obs-${obsIdx}`,
            trace_id: traceId,
            project_id: PROJECT_ID,
            type: "SPAN",
            parent_observation_id: `obs-${obsIdx - numToolCalls + tc - (numToolCalls > 0 ? 0 : 1)}`,
            name: toolName,
            level: Math.random() > 0.95 ? "ERROR" : "DEFAULT",
            environment: env,
            input: JSON.stringify({ tool: toolName, args: { path: filePath, content: tc === 0 ? CODE_SNIPPETS[t % CODE_SNIPPETS.length].slice(0, 500) : undefined } }),
            output: JSON.stringify({ success: Math.random() > 0.05, result: `Processed ${filePath}` }),
            metadata: { tool: toolName, file: filePath },
            is_deleted: 0,
            start_time: toolStart.toISOString(),
            end_time: toolEnd.toISOString(),
            created_at: toolEnd.toISOString(),
            updated_at: toolEnd.toISOString(),
            event_ts: toolEnd.toISOString(),
          });
          obsIdx++;
        }

        // Scores (roughly 1 score per 5 turns)
        if (t % 5 === 0 || t === numTurns - 1) {
          scores.push({
            _id: `${PROJECT_ID}_score-${scoreIdx}`,
            id: `score-${scoreIdx}`,
            project_id: PROJECT_ID,
            trace_id: traceId,
            observation_id: `obs-${obsIdx - 1 - numToolCalls}`,
            name: randomItem(SCORE_NAMES),
            value: 0.5 + Math.random() * 0.5, // 0.5 - 1.0
            source: Math.random() > 0.3 ? "EVAL" : "API",
            data_type: "NUMERIC",
            environment: env,
            is_deleted: 0,
            timestamp: turnEnd.toISOString(),
            created_at: turnEnd.toISOString(),
            updated_at: turnEnd.toISOString(),
            event_ts: turnEnd.toISOString(),
          });
          scoreIdx++;
        }
      }

      // Trace (one per session, with denormalized agg fields)
      const sessionEnd = new Date(sessionStart.getTime() + numTurns * 30_000);
      traces.push({
        _id: `${PROJECT_ID}_${traceId}`,
        id: traceId,
        project_id: PROJECT_ID,
        name: `coding-session-${randomItem(["feature", "bugfix", "refactor", "review", "debug"])}`,
        user_id: userId,
        session_id: sessionId,
        release: `v2.${Math.floor(Math.random() * 20)}.${Math.floor(Math.random() * 100)}`,
        version: String(Math.floor(Math.random() * 5) + 1),
        environment: env,
        public: false,
        bookmarked: Math.random() > 0.9,
        tags: [randomItem(["typescript", "python", "react", "node", "rust"]), randomItem(["feature", "bugfix", "refactor"]), model.split("-")[0]],
        input: JSON.stringify({ initial_request: USER_MESSAGES[0], workspace: "/home/user/project" }),
        output: JSON.stringify({ final_status: "completed", turns: numTurns }),
        metadata: { model, total_turns: String(numTurns), language: randomItem(["typescript", "python", "rust"]), framework: randomItem(["nextjs", "fastapi", "actix"]) },
        is_deleted: 0,
        timestamp: sessionStart.toISOString(),
        created_at: sessionStart.toISOString(),
        updated_at: sessionEnd.toISOString(),
        event_ts: sessionEnd.toISOString(),
        _obs_count: sessionObsCount,
        _obs_latency_ms: numTurns * 5000,
        _obs_usage_details: { total: sessionTotalTokens, prompt: Math.floor(sessionTotalTokens * 0.65), completion: Math.floor(sessionTotalTokens * 0.35) },
        _obs_cost_details: { total: sessionTotalCost },
        _obs_level: "DEFAULT",
        _obs_error_count: Math.floor(Math.random() * 3),
        _obs_warning_count: Math.floor(Math.random() * 5),
        _obs_default_count: sessionObsCount - Math.floor(Math.random() * 5),
        _obs_debug_count: 0,
        _scores_avg: SCORE_NAMES.slice(0, 3).map(n => ({ name: n, value: 0.6 + Math.random() * 0.4 })),
        _score_categories: SCORE_NAMES.slice(0, 3),
      });
      traceIdx++;
    }
  }

  return { traces, observations, scores };
}

// ---------------------------------------------------------------------------
// Mappings (relaxed for benchmark)
// ---------------------------------------------------------------------------
const MAPPING_SETTINGS = { number_of_shards: 1, number_of_replicas: 0, refresh_interval: "-1" };
const TRACES_MAPPING = { settings: MAPPING_SETTINGS, mappings: { dynamic: false as any, properties: {
  id: { type: "keyword" }, project_id: { type: "keyword" }, name: { type: "keyword" },
  user_id: { type: "keyword" }, session_id: { type: "keyword" }, release: { type: "keyword" },
  version: { type: "keyword" }, environment: { type: "keyword" }, public: { type: "boolean" },
  bookmarked: { type: "boolean" }, tags: { type: "keyword" }, metadata: { type: "flattened" },
  is_deleted: { type: "integer" },
  timestamp: { type: "date" }, created_at: { type: "date" }, updated_at: { type: "date" }, event_ts: { type: "date" },
  _obs_count: { type: "integer" }, _obs_latency_ms: { type: "long" },
  _obs_usage_details: { type: "object", dynamic: true as any }, _obs_cost_details: { type: "object", dynamic: true as any },
  _obs_level: { type: "keyword" }, _obs_error_count: { type: "integer" }, _obs_warning_count: { type: "integer" },
  _obs_default_count: { type: "integer" }, _obs_debug_count: { type: "integer" },
  _scores_avg: { type: "nested", properties: { name: { type: "keyword" }, value: { type: "double" } } },
  _score_categories: { type: "keyword" },
}}};
const OBS_MAPPING = { settings: MAPPING_SETTINGS, mappings: { dynamic: false as any, properties: {
  id: { type: "keyword" }, trace_id: { type: "keyword" }, project_id: { type: "keyword" },
  type: { type: "keyword" }, parent_observation_id: { type: "keyword" }, name: { type: "keyword" },
  level: { type: "keyword" }, environment: { type: "keyword" }, provided_model_name: { type: "keyword" },
  internal_model_id: { type: "keyword" }, model_parameters: { type: "text", index: false },
  total_cost: { type: "double" }, prompt_id: { type: "keyword" }, prompt_name: { type: "keyword" },
  prompt_version: { type: "integer" },
  usage_details: { type: "object", dynamic: true as any }, cost_details: { type: "object", dynamic: true as any },
  provided_usage_details: { type: "object", dynamic: true as any }, provided_cost_details: { type: "object", dynamic: true as any },
  input: { type: "text", index: false }, output: { type: "text", index: false },
  metadata: { type: "flattened" }, is_deleted: { type: "integer" },
  start_time: { type: "date" }, end_time: { type: "date" }, completion_start_time: { type: "date" },
  created_at: { type: "date" }, updated_at: { type: "date" }, event_ts: { type: "date" },
}}};
const SCORES_MAPPING = { settings: MAPPING_SETTINGS, mappings: { dynamic: false as any, properties: {
  id: { type: "keyword" }, project_id: { type: "keyword" }, trace_id: { type: "keyword" },
  observation_id: { type: "keyword" }, session_id: { type: "keyword" },
  name: { type: "keyword" }, value: { type: "double" }, source: { type: "keyword" },
  data_type: { type: "keyword" }, environment: { type: "keyword" }, is_deleted: { type: "integer" },
  timestamp: { type: "date" }, created_at: { type: "date" }, updated_at: { type: "date" }, event_ts: { type: "date" },
}}};

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------
let DATA: GeneratedData;
let dataSizeInfo = { tracesAvgBytes: 0, obsAvgBytes: 0, obsMaxBytes: 0, scoresAvgBytes: 0 };

beforeAll(async () => {
  client = new Client({ node: ES_URL });
  await client.cluster.health({ wait_for_status: "yellow", timeout: "30s" });

  // Delete indices sequentially and confirm
  for (const idx of Object.values(INDEX)) {
    try {
      const exists = await client.indices.exists({ index: idx });
      if (exists) await client.indices.delete({ index: idx });
    } catch { /* noop */ }
  }
  // Small delay to ensure deletes are fully processed
  await new Promise((r) => setTimeout(r, 500));
  await client.indices.create({ index: INDEX.traces, ...TRACES_MAPPING } as any);
  await client.indices.create({ index: INDEX.observations, ...OBS_MAPPING } as any);
  await client.indices.create({ index: INDEX.scores, ...SCORES_MAPPING } as any);

  // Generate data
  const genTimer = timer();
  DATA = generateAllData();
  const genMs = genTimer();

  // Measure document sizes
  const obsSizes = DATA.observations.map(o => JSON.stringify(o).length);
  dataSizeInfo = {
    tracesAvgBytes: Math.round(DATA.traces.reduce((a, t) => a + JSON.stringify(t).length, 0) / DATA.traces.length),
    obsAvgBytes: Math.round(obsSizes.reduce((a, b) => a + b, 0) / obsSizes.length),
    obsMaxBytes: Math.max(...obsSizes),
    scoresAvgBytes: Math.round(DATA.scores.reduce((a, s) => a + JSON.stringify(s).length, 0) / DATA.scores.length),
  };

  console.log("\n=== AI CODING SESSION DATA ===");
  console.log(`Generated in ${genMs}ms`);
  console.log(`Traces       : ${DATA.traces.length} (avg ${(dataSizeInfo.tracesAvgBytes / 1024).toFixed(1)} KB/doc)`);
  console.log(`Observations : ${DATA.observations.length} (avg ${(dataSizeInfo.obsAvgBytes / 1024).toFixed(1)} KB/doc, max ${(dataSizeInfo.obsMaxBytes / 1024).toFixed(1)} KB)`);
  console.log(`Scores       : ${DATA.scores.length} (avg ${(dataSizeInfo.scoresAvgBytes / 1024).toFixed(1)} KB/doc)`);
  console.log(`Total docs   : ${(DATA.traces.length + DATA.observations.length + DATA.scores.length).toLocaleString()}`);
  console.log(`Est. raw size: ${((DATA.traces.reduce((a, t) => a + JSON.stringify(t).length, 0) + obsSizes.reduce((a, b) => a + b, 0) + DATA.scores.reduce((a, s) => a + JSON.stringify(s).length, 0)) / 1024 / 1024).toFixed(1)} MB\n`);

  // Bulk write
  const BATCH = 2000;

  const tWrite = timer();
  for (let b = 0; b < DATA.traces.length; b += BATCH) {
    const ops: unknown[] = [];
    for (let i = b; i < Math.min(b + BATCH, DATA.traces.length); i++) {
      const { _id, ...body } = DATA.traces[i];
      ops.push({ index: { _index: INDEX.traces, _id } });
      ops.push(body);
    }
    await client.bulk({ operations: ops as any[], refresh: false });
  }
  const tMs = tWrite();

  const oWrite = timer();
  for (let b = 0; b < DATA.observations.length; b += BATCH) {
    const ops: unknown[] = [];
    for (let i = b; i < Math.min(b + BATCH, DATA.observations.length); i++) {
      const { _id, ...body } = DATA.observations[i];
      ops.push({ index: { _index: INDEX.observations, _id } });
      ops.push(body);
    }
    await client.bulk({ operations: ops as any[], refresh: false });
  }
  const oMs = oWrite();

  const sWrite = timer();
  for (let b = 0; b < DATA.scores.length; b += BATCH) {
    const ops: unknown[] = [];
    for (let i = b; i < Math.min(b + BATCH, DATA.scores.length); i++) {
      const { _id, ...body } = DATA.scores[i];
      ops.push({ index: { _index: INDEX.scores, _id } });
      ops.push(body);
    }
    await client.bulk({ operations: ops as any[], refresh: false });
  }
  const sMs = sWrite();

  const rTimer = timer();
  await client.indices.refresh({ index: Object.values(INDEX).join(",") });
  const refreshMs = rTimer();

  console.log("=== WRITE PERFORMANCE ===");
  console.log(`Traces       : ${tMs}ms (${Math.round(DATA.traces.length / tMs * 1000)} docs/s)`);
  console.log(`Observations : ${oMs}ms (${Math.round(DATA.observations.length / oMs * 1000)} docs/s)`);
  console.log(`Scores       : ${sMs}ms (${Math.round(DATA.scores.length / sMs * 1000)} docs/s)`);
  console.log(`Refresh      : ${refreshMs}ms\n`);
}, 300_000);

afterAll(async () => {
  let stats: any;
  try {
    stats = await client.indices.stats({ index: Object.values(INDEX).join(",") });
  } catch { stats = { indices: {} }; }
  console.log("\n=== INDEX SIZES (after compaction) ===");
  for (const [name, idx] of Object.entries(INDEX)) {
    const s = (stats.indices as any)?.[idx]?.primaries?.store;
    const d = (stats.indices as any)?.[idx]?.primaries?.docs;
    console.log(`${name.padEnd(15)} : ${(s?.size_in_bytes / 1024 / 1024).toFixed(1)} MB, ${d?.count?.toLocaleString()} docs`);
  }
  const { execSync } = await import("child_process");
  try {
    const ds = execSync('docker stats langfuse-es --no-stream --format "CPU: {{.CPUPerc}} | MEM: {{.MemUsage}} ({{.MemPerc}})"').toString().trim();
    console.log(`\n=== CONTAINER RESOURCES ===\n${ds}\n`);
  } catch { /* */ }

  for (const idx of Object.values(INDEX)) {
    try { await client.indices.delete({ index: idx }); } catch { /* */ }
  }
  await client.close();
});

// ---------------------------------------------------------------------------
// Benchmark helper
// ---------------------------------------------------------------------------
async function bench(label: string, fn: () => Promise<unknown>, n = 20) {
  await fn(); await fn(); // warm up
  const times: number[] = [];
  for (let i = 0; i < n; i++) { const t = timer(); await fn(); times.push(t()); }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length * 0.5)];
  const p95 = times[Math.floor(times.length * 0.95)];
  const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length);
  console.log(`  ${label.padEnd(55)} p50=${String(p50).padStart(4)}ms  p95=${String(p95).padStart(4)}ms  avg=${String(avg).padStart(4)}ms`);
  return { p50, p95, avg };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("Coding Session: Point Queries", () => {
  it("get single trace (session detail page)", async () => {
    const r = await bench("getTraceById (coding session)", () =>
      client.search({ index: INDEX.traces, body: {
        query: { bool: { filter: [{ term: { id: "trace-100" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        size: 1,
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);

  it("get single observation with full IO (view LLM call detail)", async () => {
    const r = await bench("getObservation with IO (large doc)", () =>
      client.search({ index: INDEX.observations, body: {
        query: { bool: { filter: [{ term: { id: "obs-5000" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        size: 1,
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);

  it("get single observation WITHOUT IO (table row)", async () => {
    const r = await bench("getObservation no IO (_source_excludes)", () =>
      client.search({ index: INDEX.observations, body: {
        query: { bool: { filter: [{ term: { id: "obs-5000" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        _source: { excludes: ["input", "output", "model_parameters"] },
        size: 1,
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);
});

describe("Coding Session: Trace Observation Tree (100+ turns)", () => {
  it("load all observations for a 100+ turn session", async () => {
    const r = await bench("getObservationsForTrace (~300 obs)", () =>
      client.search({ index: INDEX.observations, body: {
        query: { bool: { filter: [{ term: { trace_id: "trace-0" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        _source: { excludes: ["input", "output", "model_parameters"] },
        sort: [{ start_time: "asc" }],
        size: 500,
      }}));
    expect(r.p95).toBeLessThan(100);
  }, 30_000);

  it("load all observations WITH IO for a session (heavy)", async () => {
    const r = await bench("getObservationsForTrace with IO (~300 obs)", () =>
      client.search({ index: INDEX.observations, body: {
        query: { bool: { filter: [{ term: { trace_id: "trace-0" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        sort: [{ start_time: "asc" }],
        size: 500,
      }}));
    expect(r.p95).toBeLessThan(500);
  }, 30_000);

  it("get scores for a 100+ turn session", async () => {
    const r = await bench("getScoresForTrace (~25 scores)", () =>
      client.search({ index: INDEX.scores, body: {
        query: { bool: { filter: [{ term: { trace_id: "trace-0" } }, { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        sort: [{ timestamp: "desc" }],
        size: 100,
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);
});

describe("Coding Session: Table Listing", () => {
  it("traces table page 1 (50 rows, no IO)", async () => {
    const r = await bench("tracesTable page1 (50 rows)", () =>
      client.search({ index: INDEX.traces, body: {
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        _source: { excludes: ["input", "output"] },
        sort: [{ timestamp: "desc" }], size: 50, from: 0,
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);

  it("traces table filtered by model + environment", async () => {
    const r = await bench("tracesTable (model=gpt-4, env=production)", () =>
      client.search({ index: INDEX.traces, body: {
        query: { bool: { filter: [
          { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } },
          { term: { "metadata.model": "gpt-4o-2024-11-20" } }, { term: { environment: "production" } },
        ] } },
        _source: { excludes: ["input", "output"] },
        sort: [{ timestamp: "desc" }], size: 50,
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);

  it("observations table (GENERATION only, 50 rows)", async () => {
    const r = await bench("obsTable (type=GENERATION, 50 rows)", () =>
      client.search({ index: INDEX.observations, body: {
        query: { bool: { filter: [
          { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }, { term: { type: "GENERATION" } },
        ] } },
        _source: { excludes: ["input", "output", "model_parameters"] },
        sort: [{ start_time: "desc" }], size: 50,
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);

  it("observations table count with complex filter", async () => {
    const r = await bench("obsTableCount (model + env + type filter)", () =>
      client.count({ index: INDEX.observations, body: {
        query: { bool: { filter: [
          { term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } },
          { term: { type: "GENERATION" } }, { term: { environment: "production" } },
          { exists: { field: "provided_model_name" } },
        ] } },
      }}));
    expect(r.p95).toBeLessThan(50);
  }, 30_000);
});

describe("Coding Session: Dashboard Aggregations", () => {
  it("daily cost by model (date_histogram + terms)", async () => {
    const r = await bench("dashboard: daily cost by model (30d)", () =>
      client.search({ index: INDEX.observations, body: {
        size: 0,
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }, { term: { type: "GENERATION" } }] } },
        aggs: {
          by_day: {
            date_histogram: { field: "start_time", calendar_interval: "day", min_doc_count: 0 },
            aggs: {
              by_model: { terms: { field: "provided_model_name", size: 10 },
                aggs: { cost: { sum: { field: "total_cost" } }, tokens: { sum: { field: "usage_details.total" } } },
              },
            },
          },
        },
      }}));
    expect(r.p95).toBeLessThan(200);
  }, 30_000);

  it("session metrics composite (cost, tokens, duration per session)", async () => {
    const r = await bench("sessions composite (50 sessions page)", () =>
      client.search({ index: INDEX.traces, body: {
        size: 0,
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }, { exists: { field: "session_id" } }] } },
        aggs: {
          sessions: {
            composite: { size: 50, sources: [{ session_id: { terms: { field: "session_id" } } }] },
            aggs: {
              total_cost: { sum: { field: "_obs_cost_details.total" } },
              total_tokens: { sum: { field: "_obs_usage_details.total" } },
              obs_count: { sum: { field: "_obs_count" } },
              duration: { max: { field: "event_ts" } },
            },
          },
        },
      }}));
    expect(r.p95).toBeLessThan(100);
  }, 30_000);

  it("user activity leaderboard (top 20 users by session count)", async () => {
    const r = await bench("user leaderboard (top 20 by sessions)", () =>
      client.search({ index: INDEX.traces, body: {
        size: 0,
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }] } },
        aggs: {
          users: {
            terms: { field: "user_id", size: 20, order: { _count: "desc" } },
            aggs: {
              total_cost: { sum: { field: "_obs_cost_details.total" } },
              total_tokens: { sum: { field: "_obs_usage_details.total" } },
              unique_sessions: { cardinality: { field: "session_id" } },
            },
          },
        },
      }}));
    expect(r.p95).toBeLessThan(100);
  }, 30_000);

  it("score distribution histogram", async () => {
    const r = await bench("score distribution (histogram bins=20)", () =>
      client.search({ index: INDEX.scores, body: {
        size: 0,
        query: { bool: { filter: [{ term: { project_id: PROJECT_ID } }, { term: { is_deleted: 0 } }, { term: { data_type: "NUMERIC" } }] } },
        aggs: {
          by_name: {
            terms: { field: "name", size: 10 },
            aggs: { dist: { histogram: { field: "value", interval: 0.05, min_doc_count: 0 } } },
          },
        },
      }}));
    expect(r.p95).toBeLessThan(100);
  }, 30_000);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createAiProviderRouter } from "../src/aiProviders.mjs";
import { createFirebaseAuthVerifier } from "../src/auth.mjs";
import { createBuildQueueManager } from "../src/buildWorker.mjs";
import { createMyraaBackendServer } from "../src/server.mjs";
import { redactSecrets } from "../src/superBrain/MyraaCollaborationLogger.mjs";
import { MyraaMasterOrchestrator } from "../src/superBrain/MyraaMasterOrchestrator.mjs";
import { MyraaTaskClassifier } from "../src/superBrain/MyraaTaskClassifier.mjs";

function makeEmulatorJwt(uid, email = "dev@myraa.test") {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: uid,
      user_id: uid,
      email,
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  ).toString("base64url");
  return `${header}.${payload}.`;
}

test("MyraaTaskClassifier accurately classifies all 11 task types and complexity levels", () => {
  const classifier = new MyraaTaskClassifier();

  assert.equal(classifier.classify({ prompt: "Hello, how are you today?" }).taskType, "GENERAL_CONVERSATION");
  assert.equal(classifier.classify({ prompt: "Hello, how are you today?" }).complexity, "LOW");

  const coding = classifier.classify({
    prompt: "Design a production Kotlin Compose authentication module with JWT refresh, SQL injection defense, and unit tests."
  });
  assert.equal(coding.taskType, "CODING_PROGRAMMING");
  assert.equal(coding.complexity, "HIGH");
  assert.equal(coding.requiresSecurityReview, true);

  assert.equal(
    classifier.classify({ prompt: "Step-by-step architecture trade-off evaluation for distributed consensus." }).taskType,
    "COMPLEX_REASONING"
  );
  assert.equal(
    classifier.classify({ prompt: "Compare Render vs Cloud Run pros and cons in market analysis." }).taskType,
    "RESEARCH_INFO"
  );
  assert.equal(
    classifier.classify({ prompt: "Write a short sci-fi story poem about a luminous AI orb." }).taskType,
    "CREATIVE_WRITING"
  );
  assert.equal(
    classifier.classify({ prompt: "Translate this paragraph into Bengali." }).taskType,
    "TRANSLATION"
  );
  assert.equal(
    classifier.classify({ prompt: "Solve the integral equation x^2 + 3x = 10 and prove the derivative." }).taskType,
    "MATHEMATICS"
  );
  assert.equal(
    classifier.classify({ prompt: "Debug this HTTP 503 timeout exception in Node backend." }).taskType,
    "TECHNICAL_TROUBLESHOOTING"
  );
  assert.equal(
    classifier.classify({ prompt: "Summarize the key bullet points briefly." }).taskType,
    "SUMMARIZATION"
  );
  assert.equal(
    classifier.classify({ prompt: "What objects are in this image screenshot?", hasImage: true }).taskType,
    "IMAGE_UNDERSTANDING"
  );
  assert.equal(
    classifier.classify({ prompt: "Analyze this PDF contract specification carefully.", hasDocument: true }).taskType,
    "DOCUMENT_ANALYSIS"
  );
});

test("MyraaModelRegistry enforces Free-First policy and never exposes unverified configured keys as WORKING", () => {
  const aiRouter = createAiProviderRouter({
    env: {
      GROQ_API_KEY: "gsk_free_key_12345678",
      OPENAI_API_KEY: "sk-paid-openai-should-not-auto-route-1234"
    }
  });
  const orchestrator = new MyraaMasterOrchestrator({ aiRouter });
  const registry = orchestrator.getRegistrySnapshot({ includePaid: true });

  const groqModel = registry.models.find((m) => m.providerId === "groq" && m.modelId === "openai/gpt-oss-120b");
  assert.ok(groqModel);
  assert.equal(groqModel.freeEligible, true);
  assert.equal(groqModel.diagnosticState, "CONFIGURED"); // Not WORKING until verified!
  assert.equal(groqModel.availability, "AVAILABLE");

  const paidOpenAi = registry.models.find((m) => m.providerId === "openai_gpt");
  assert.ok(paidOpenAi);
  assert.equal(paidOpenAi.freeEligible, false);
  assert.equal(paidOpenAi.availability, "PAID_RESTRICTED");
});

test("Multi-AI collaboration runs specialist models, peer cross-review, disagreement detection, and clean synthesis without leaking keys", async () => {
  const callLog = [];
  const groqSecret = "gsk_super_secret_groq_987654";
  const mistralSecret = "mistral_secret_key_54321";

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const body = JSON.parse(String(init.body || "{}"));
    const sys = String(body?.messages?.[0]?.content || "");
    callLog.push({ u, model: body.model, sys });

    if (u.includes("api.groq.com")) {
      if (sys.includes("Master Synthesizer")) {
        return new Response(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  content: "Synthesized production auth guide: use short-lived JWTs with rotating refresh tokens and strict RBAC."
                }
              }
            ],
            usage: { prompt_tokens: 40, completion_tokens: 28 }
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: "Specialist A answer: Recommended to use PKCE OAuth and verified Bearer tokens."
              }
            }
          ],
          usage: { prompt_tokens: 18, completion_tokens: 15 }
        }),
        { status: 200 }
      );
    }

    if (u.includes("api.mistral.ai")) {
      if (sys.includes("peer reviewer")) {
        return new Response(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    disagreementDetected: true,
                    summary: "Specialist B flagged long expiry; align on 15-minute access token lifetime."
                  })
                }
              }
            ],
            usage: { prompt_tokens: 22, completion_tokens: 18 }
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              message: {
                content: "Specialist B answer: Not recommended to keep permanent tokens; enforce short expiry."
              }
            }
          ],
          usage: { prompt_tokens: 20, completion_tokens: 16 }
        }),
        { status: 200 }
      );
    }

    return new Response("{}", { status: 404 });
  };

  const aiRouter = createAiProviderRouter({
    env: {
      GROQ_API_KEY: groqSecret,
      MISTRAL_API_KEY: mistralSecret,
      OPENAI_API_KEY: "sk-paid-key-must-never-be-called-0000"
    },
    fetchImpl: mockFetch
  });

  const orchestrator = new MyraaMasterOrchestrator({ aiRouter, dedupTtlMs: 3000 });
  const observedPhases = [];

  const result = await orchestrator.orchestrate({
    mode: "AUTO",
    prompt: "Design a production authentication and security architecture with threat model, OAuth refresh flow, and unit tests.",
    history: [{ role: "user", content: "We are building MYRAA backend." }],
    onPhase: (ev) => observedPhases.push(ev.status)
  });

  assert.equal(observedPhases[0], "Analyzing");
  assert.ok(observedPhases.includes("Routing"));
  assert.ok(observedPhases.includes("Consulting AI"));
  assert.ok(observedPhases.includes("Reviewing"));
  assert.ok(observedPhases.includes("Synthesizing"));
  assert.equal(observedPhases[observedPhases.length - 1], "Completed");

  assert.match(result.text, /Synthesized production auth guide/);
  assert.equal(result.activity.crossReview.completed, true);
  assert.equal(result.activity.crossReview.disagreementDetected, true);
  assert.ok(result.activity.collaborationSummary.modelsConsulted.length >= 2);
  assert.equal(callLog.some((c) => c.u.includes("api.openai.com")), false);

  const serializedActivity = JSON.stringify(result.activity);
  assert.equal(serializedActivity.includes(groqSecret), false);
  assert.equal(serializedActivity.includes(mistralSecret), false);

  // Deduplication check: identical rapid retry should return cached response without calling upstream APIs again
  const callCountBeforeDedup = callLog.length;
  const cachedResult = await orchestrator.orchestrate({
    mode: "AUTO",
    prompt: "Design a production authentication and security architecture with threat model, OAuth refresh flow, and unit tests.",
    history: [{ role: "user", content: "We are building MYRAA backend." }]
  });
  assert.equal(callLog.length, callCountBeforeDedup);
  assert.equal(cachedResult.activity.collaborationSummary.deduplicated, true);
});

test("MyraaFallbackManager handles rate limits, timeouts, and invalid models without repeating failed models or falling back to paid models", async () => {
  const attemptedUrls = [];
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    attemptedUrls.push(u);
    if (u.includes("api.groq.com")) {
      return new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), { status: 429 });
    }
    if (u.includes("api.mistral.ai")) {
      return new Response(JSON.stringify({ error: { message: "Model not found" } }), { status: 404 });
    }
    if (u.includes("api.sambanova.ai")) {
      return new Response(
        JSON.stringify({
          model: "Meta-Llama-3.3-70B-Instruct",
          choices: [{ message: { content: "Recovered cleanly on SambaNova free tier." } }],
          usage: { prompt_tokens: 10, completion_tokens: 8 }
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.openai.com")) {
      throw new Error("Paid OpenAI model MUST NEVER be invoked as automatic fallback!");
    }
    return new Response("{}", { status: 503 });
  };

  const aiRouter = createAiProviderRouter({
    env: {
      GROQ_API_KEY: "gsk_rate_limited_key_1234",
      MISTRAL_API_KEY: "mistral_invalid_model_key_1234",
      SAMBANOVA_API_KEY: "samba_healthy_key_12345678",
      OPENAI_API_KEY: "sk-paid-openai-forbidden-fallback"
    },
    fetchImpl: mockFetch
  });

  const orchestrator = new MyraaMasterOrchestrator({ aiRouter, dedupTtlMs: 0 });
  const res = await orchestrator.orchestrate({
    mode: "SINGLE",
    preferredProviderId: "groq",
    preferredModelId: "openai/gpt-oss-120b",
    prompt: "Quick ping test",
    allowFallback: true
  });

  assert.equal(res.providerId, "sambanova");
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.activity.fallbackStatus.triggered, true);
  assert.equal(attemptedUrls.some((u) => u.includes("api.openai.com")), false);

  // Also test timeout recovery via slow upstream abort
  const slowFetch = (url, init = {}) => {
    const u = String(url);
    if (u.includes("api.groq.com")) {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
      });
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          model: "Meta-Llama-3.3-70B-Instruct",
          choices: [{ message: { content: "SambaNova rescued timed-out Groq request." } }]
        }),
        { status: 200 }
      )
    );
  };
  const timeoutRouter = createAiProviderRouter({
    env: {
      GROQ_API_KEY: "gsk_slow_timeout_key_1234",
      SAMBANOVA_API_KEY: "samba_fast_backup_key_1234"
    },
    fetchImpl: slowFetch
  });
  const timeoutOrch = new MyraaMasterOrchestrator({ aiRouter: timeoutRouter, timeoutMs: 40, dedupTtlMs: 0 });
  const timeoutRes = await timeoutOrch.orchestrate({
    mode: "SINGLE",
    preferredProviderId: "groq",
    prompt: "Say hello"
  });
  assert.equal(timeoutRes.providerId, "sambanova");
  assert.equal(timeoutRes.fallbackUsed, true);
});

test("Server /v1/brain/* routes enforce Auth, stream SSE orchestration phases, support Google Gemini x-goog-api-key, and report truthful diagnostics", async () => {
  const groqKey = "gsk_server_stream_key_1234";
  const geminiKey = "AIzaSyFakeServerGeminiKey123456789";

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://generativelanguage.googleapis.com/v1beta/models") {
      assert.equal(init.headers["x-goog-api-key"], geminiKey);
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }] }), { status: 200 });
    }
    if (u.includes("generativelanguage.googleapis.com") && u.includes(":generateContent")) {
      assert.equal(init.headers["x-goog-api-key"], geminiKey);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Gemini native REST response verified." }] } }],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 7 }
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.groq.com/openai/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "openai/gpt-oss-120b" }] }), { status: 200 });
    }
    if (u.includes("api.groq.com/openai/v1/chat/completions")) {
      return new Response(
        JSON.stringify({
          model: "openai/gpt-oss-120b",
          choices: [{ message: { content: "Groq live reply OK." } }],
          usage: { prompt_tokens: 6, completion_tokens: 5 }
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const aiRouter = createAiProviderRouter({
    env: {
      GROQ_API_KEY: groqKey,
      GEMINI_API_KEY: geminiKey
    },
    fetchImpl: mockFetch
  });
  const server = createMyraaBackendServer({
    verifyAuth: createFirebaseAuthVerifier({ allowEmulatorTokens: true }),
    aiRouter,
    buildManager: createBuildQueueManager({ env: {} })
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const jwt = makeEmulatorJwt("brain_tester");

  try {
    // 1. Auth enforcement
    const unauth = await fetch(`${baseUrl}/v1/brain/diagnostics`);
    assert.equal(unauth.status, 401);

    // 2. Pre-probe diagnostics: configured providers must NOT falsely say WORKING yet
    const preDiag = await (
      await fetch(`${baseUrl}/v1/brain/diagnostics?probe=false`, {
        headers: { Authorization: `Bearer ${jwt}` }
      })
    ).json();
    assert.equal(preDiag.subsystems.length, 11);
    const groqPre = preDiag.providers.find((p) => p.providerId === "groq");
    assert.equal(groqPre.diagnosticState, "CONFIGURED");

    // 3. Live probe diagnostics upgrades verified providers to WORKING
    const postDiag = await (
      await fetch(`${baseUrl}/v1/brain/diagnostics?probe=true`, {
        headers: { Authorization: `Bearer ${jwt}` }
      })
    ).json();
    const geminiPost = postDiag.providers.find((p) => p.providerId === "google_gemini");
    assert.equal(geminiPost.diagnosticState, "WORKING");
    assert.equal(postDiag.summary.multiAiReady, true);

    // 4. SSE stream /v1/brain/stream
    const sseResp = await fetch(`${baseUrl}/v1/brain/stream`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        mode: "SINGLE",
        preferredProviderId: "google_gemini",
        preferredModelId: "gemini-2.5-flash",
        prompt: "Say hello from Gemini REST!"
      })
    });
    assert.equal(sseResp.status, 200);
    const rawSse = await sseResp.text();
    assert.match(rawSse, /"Analyzing"/);
    assert.match(rawSse, /"Routing"/);
    assert.match(rawSse, /"Consulting AI"/);
    assert.match(rawSse, /Gemini native REST response verified/);
    assert.match(rawSse, /"Completed"/);
    assert.equal(redactSecrets(rawSse).includes(geminiKey), false);
    assert.equal(rawSse.includes(geminiKey), false);
    assert.equal(rawSse.includes(groqKey), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

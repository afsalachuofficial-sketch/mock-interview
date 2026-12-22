/* =====================================================================
   DEFAULT PRODUCT CONFIG
   ---------------------------------------------------------------------
   Models, role families, levels, rounds, interviewer rules and scoring.
   Any top-level key can be overridden without a redeploy by writing a
   row to the D1 `config` table (key = top-level name, value_json = JSON).
   See README "Changing models or prompts".
   ===================================================================== */

export const DEFAULT_CONFIG = {
  /* ---------- Models (first one the user's key can use wins) ---------- */
  models: {
    gemini: {
      live: ["gemini-4-live", "gemini-3.8-live", "gemini-3.1-flash-live-preview"],
      text: ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite"],
      // Models that can use Google Search grounding for the brief. Gemini 2.5 was shut down in Oct 2026;
      // keep this list in step with Google's grounding docs or the brief silently loses web search.
      // On Gemini 3+ search is free up to 5,000 queries a month per key, then billed to the user's key.
      search: ["gemini-3.6-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
      // Faster models tried first for the brief (search + writing; speed matters more than depth there).
      fast: ["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
      // Thinking level per model (generationConfig.thinkingConfig.thinkingLevel). Lower = faster.
      // Unlisted Gemini 3+/4 models get "low". 3.8-flash has no "minimal".
      thinking: { "gemini-3.8-flash": "low", "gemini-3.6-flash": "minimal", "gemini-3.5-flash-lite": "minimal", "gemini-3.1-flash-lite": "minimal" },
      // Set voiceName to force one voice. Empty: picked from the interviewer's gender.
      voiceName: "",
      voices: { male: "Charon", female: "Kore" },
      // Live WebSocket endpoints tried in order with an ephemeral token.
      liveWs: [
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained",
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained",
      ],
    },
    openai: {
      live: ["gpt-realtime-2.1", "gpt-realtime-2.1-mini", "gpt-realtime"],
      text: ["gpt-5.5-mini", "gpt-5.5", "gpt-5-mini", "gpt-5", "gpt-4.1-mini", "gpt-4o-mini"],
      transcribe: "gpt-4o-mini-transcribe",
      voice: "marin",
      voices: { male: "cedar", female: "marin" },
    },
    anthropic: {
      text: ["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-sonnet-4-5", "claude-haiku-4-5"],
    },
  },

  requestTimeoutSeconds: 90,
  lengths: [5, 10, 15, 30, 45],
  defaultLength: 15,

  /* ---------- Live call behaviour ---------- */
  call: {
    cameraFrameEverySeconds: 3,
    cameraFrameWidth: 512,
    cameraJpegQuality: 0.6,
    reportSnapshots: 6,
    cutInAfterSeconds: 120,
    wrapUpWarningMinutes: 2,
    silenceToEndTurnMs: 900,
    voiceLevel: 0.015,
    answerGapSeconds: 6,
    autosaveEverySeconds: 30,
  },

  /* ---------- Data retention (days) ---------- */
  retention: {
    snapshotsDays: 30,
    sessionsDays: 365,
    inactiveAccountDays: 730,
  },

  /* ---------- Per-user limits (abuse protection on our own servers) ---------- */
  limits: {
    aiCallsPerHour: 120,
    tokensPerHour: 30,
    sessionsPerDay: 20,
  },

  /* ---------- Experience levels ---------- */
  levels: {
    fresher: {
      label: "Fresher (0-1 yr)",
      who: "a fresher or recent graduate with little or no full-time work experience",
      probe: "Ask about college projects, internships, part-time work, coursework and how they learn. Expect simple, honest examples, not big business numbers. Be fair and calm; a fresher is nervous. Still ask follow-ups to see real understanding.",
      bar: "an entry-level hire who can learn fast, explain their own projects clearly and show basic role knowledge",
    },
    junior: {
      label: "Junior (1-3 yrs)",
      who: "an early-career professional with 1 to 3 years of experience",
      probe: "Ask for specific examples from their work, what THEY did, and basic results. Check fundamentals of the role and how they handle feedback and mistakes.",
      bar: "a junior hire who delivers their own work reliably with some guidance",
    },
    mid: {
      label: "Mid-level (3-6 yrs)",
      who: "a mid-level professional with 3 to 6 years of experience",
      probe: "Probe ownership, numbers against a baseline, trade-offs and working with other teams. Challenge vague or 'we'-only answers.",
      bar: "a mid-level hire who owns outcomes end to end with little supervision",
    },
    senior: {
      label: "Senior (6+ yrs)",
      who: "a senior professional with 6 or more years of experience, possibly leading people",
      probe: "Probe like a senior interviewer: scope, numbers against a baseline, trade-offs, failures, leading people, decisions under pressure and influence across teams. Push back on rounded numbers.",
      bar: "a senior hire who sets direction, leads others and owns business results",
    },
  },

  /* ---------- Role families ---------- */
  // Each family defines the hiring-manager skills and its own skills round.
  roleFamilies: {
    tech: {
      label: "Software and IT",
      hmSkills: [
        { id: "projects", name: "Own projects: role, decisions and results" },
        { id: "impact", name: "Results and impact" },
        { id: "problem", name: "Problem solving" },
        { id: "ownership", name: "Ownership and teamwork" },
      ],
      skillsRound: {
        label: "Technical discussion",
        interviewer: "a senior engineer running a spoken technical round (no live coding)",
        style: "Spoken technical round. Ask about fundamentals relevant to the JD (languages, frameworks, databases, APIs, basics of system design scaled to the level). Ask them to explain one project's architecture, a bug they fixed and how they debugged it, and one design trade-off. Ask them to talk through how they would approach a small problem out loud. Probe 'why' behind choices.",
        skills: [
          { id: "fundamentals", name: "Technical fundamentals" },
          { id: "explain", name: "Explaining technical ideas clearly" },
          { id: "debugging", name: "Debugging and problem solving" },
          { id: "design", name: "Design trade-offs" },
        ],
      },
    },
    data: {
      label: "Data and analytics",
      hmSkills: [
        { id: "projects", name: "Own analyses: role, decisions and results" },
        { id: "impact", name: "Results backed by numbers" },
        { id: "insight", name: "Turning data into decisions" },
        { id: "stakeholders", name: "Working with stakeholders" },
      ],
      skillsRound: {
        label: "Analytics case",
        interviewer: "a senior analyst running a spoken analytics case",
        style: "Spoken analytics case. Give one realistic business question (e.g. a metric dropped 15% last week). Expect them to clarify, list hypotheses, say which data and SQL they would use, and give a clear recommendation. Ask one basic statistics or SQL concept question suited to the level.",
        skills: [
          { id: "structure", name: "Structuring the problem" },
          { id: "fundamentals", name: "Stats, SQL and tools" },
          { id: "insight", name: "Turning data into decisions" },
          { id: "recommendation", name: "Clear recommendation" },
        ],
      },
    },
    product: {
      label: "Product management",
      hmSkills: [
        { id: "ownership", name: "Ownership and scope" },
        { id: "users", name: "User and problem understanding" },
        { id: "prioritise", name: "Prioritisation" },
        { id: "stakeholders", name: "Working with engineering and design" },
      ],
      skillsRound: {
        label: "Product case",
        interviewer: "a product lead running a product sense case",
        style: "Product case. Ask them to improve or design a product feature related to the company. Expect: clarify the goal, pick a user segment, list pain points, prioritise, propose a solution and a success metric. Push back once on their metric.",
        skills: [
          { id: "users", name: "User and problem understanding" },
          { id: "structure", name: "Structure" },
          { id: "prioritise", name: "Prioritisation" },
          { id: "metrics", name: "Metrics and success criteria" },
        ],
      },
    },
    design: {
      label: "Design (UI/UX)",
      hmSkills: [
        { id: "process", name: "Design process" },
        { id: "users", name: "User research and empathy" },
        { id: "feedback", name: "Handling feedback" },
        { id: "collab", name: "Working with product and engineering" },
      ],
      skillsRound: {
        label: "Portfolio walkthrough",
        interviewer: "a senior product designer reviewing the candidate's portfolio verbally",
        style: "Portfolio walkthrough. Ask them to walk through one project: the problem, users, research, options explored, final design and outcome. Probe why they chose one option over another, what they would change now, and how they measured success.",
        skills: [
          { id: "storytelling", name: "Explaining the project" },
          { id: "process", name: "Design process" },
          { id: "decisions", name: "Design decisions and trade-offs" },
          { id: "outcome", name: "Outcome and measurement" },
        ],
      },
    },
    sales: {
      label: "Sales and business development",
      hmSkills: [
        { id: "ownership", name: "Ownership and targets" },
        { id: "impact", name: "Results backed by numbers" },
        { id: "clients", name: "Client and relationship management" },
        { id: "commercial", name: "Commercial sense (pipeline, negotiation)" },
      ],
      skillsRound: {
        label: "Sales role-play",
        interviewer: "a realistic, busy prospective client (you stay in character the whole time)",
        style: "Role-play. First set the scene in one or two sentences as the interviewer (who you are as the client, your company, and what the candidate must achieve). Then switch into character and STAY in character. Be busy and a little sceptical, with a real problem you reveal only to good discovery questions. Raise at least two objections (price, timing, a current vendor, approval). Agree to a next step only if earned. Near the end, step out of character and close.",
        skills: [
          { id: "opening", name: "Opening" },
          { id: "discovery", name: "Discovery and listening" },
          { id: "objections", name: "Objection handling" },
          { id: "nextstep", name: "Securing a next step" },
        ],
      },
    },
    marketing: {
      label: "Marketing",
      hmSkills: [
        { id: "campaigns", name: "Campaign ownership" },
        { id: "impact", name: "Results backed by numbers" },
        { id: "audience", name: "Audience understanding" },
        { id: "stakeholders", name: "Working with other teams" },
      ],
      skillsRound: {
        label: "Marketing case",
        interviewer: "a marketing lead running a spoken campaign case",
        style: "Marketing case. Ask them to plan a launch or growth campaign for the company's product with a small budget. Expect: target audience, message, channels, budget split, and how they will measure it. Push back on one channel choice.",
        skills: [
          { id: "audience", name: "Audience understanding" },
          { id: "plan", name: "Campaign plan" },
          { id: "channels", name: "Channel choices" },
          { id: "metrics", name: "Measurement" },
        ],
      },
    },
    ops: {
      label: "Operations",
      hmSkills: [
        { id: "ownership", name: "Ownership and scope" },
        { id: "process", name: "Process improvement" },
        { id: "impact", name: "Results backed by numbers" },
        { id: "stakeholders", name: "Coordination with teams" },
      ],
      skillsRound: {
        label: "Operations case",
        interviewer: "an operations manager running a spoken case",
        style: "Operations case. Give one realistic operational problem (delays, rising costs, a broken process). Give basic facts only; share more when asked. Expect them to clarify, find root causes, do light maths and recommend a plan with owners and timelines.",
        skills: [
          { id: "problem", name: "Understanding the problem" },
          { id: "structure", name: "Structure" },
          { id: "numbers", name: "Numbers (light)" },
          { id: "recommendation", name: "Clear plan" },
        ],
      },
    },
    finance: {
      label: "Finance and accounting",
      hmSkills: [
        { id: "ownership", name: "Ownership and scope" },
        { id: "accuracy", name: "Accuracy and controls" },
        { id: "impact", name: "Results backed by numbers" },
        { id: "stakeholders", name: "Working with stakeholders" },
      ],
      skillsRound: {
        label: "Finance case",
        interviewer: "a finance manager running a spoken case",
        style: "Finance case. Ask role-relevant concept questions (statements, reconciliation, budgeting, GST or tax basics as relevant to the JD, scaled to the level), then one small scenario such as explaining a variance or cutting costs. Expect clear reasoning and simple maths.",
        skills: [
          { id: "fundamentals", name: "Finance fundamentals" },
          { id: "analysis", name: "Analysis" },
          { id: "numbers", name: "Numbers" },
          { id: "recommendation", name: "Clear recommendation" },
        ],
      },
    },
    hr: {
      label: "HR and recruitment",
      hmSkills: [
        { id: "hiring", name: "Hiring and sourcing" },
        { id: "people", name: "Employee relations" },
        { id: "impact", name: "Results backed by numbers" },
        { id: "process", name: "Policies and process" },
      ],
      skillsRound: {
        label: "HR scenario",
        interviewer: "an HR head running a scenario round",
        style: "Scenario round. Give two or three realistic people situations (a hard-to-fill role, an employee complaint, a manager conflict). Expect fair, practical handling that respects policy and people.",
        skills: [
          { id: "judgment", name: "Judgment" },
          { id: "people", name: "Handling people fairly" },
          { id: "process", name: "Policies and process" },
          { id: "communication2", name: "Difficult conversations" },
        ],
      },
    },
    support: {
      label: "Customer support and success",
      hmSkills: [
        { id: "customers", name: "Customer focus" },
        { id: "problem", name: "Problem solving" },
        { id: "impact", name: "Results backed by numbers" },
        { id: "process", name: "Process and tools" },
      ],
      skillsRound: {
        label: "Customer role-play",
        interviewer: "an upset customer (you stay in character the whole time)",
        style: "Role-play. Set the scene in one sentence, then play an unhappy customer with a real problem. Stay in character. Test empathy, clear questions, ownership, a realistic fix and a follow-up. Near the end, step out of character and close.",
        skills: [
          { id: "empathy", name: "Empathy and tone" },
          { id: "problem", name: "Finding the real problem" },
          { id: "resolution", name: "Resolution" },
          { id: "followup", name: "Ownership and follow-up" },
        ],
      },
    },
    general: {
      label: "Other / general",
      hmSkills: [
        { id: "ownership", name: "Ownership" },
        { id: "impact", name: "Results" },
        { id: "problem", name: "Problem solving" },
        { id: "teamwork", name: "Teamwork" },
      ],
      skillsRound: {
        label: "Situational round",
        interviewer: "a manager running a situational round",
        style: "Situational round. Ask 3-4 'what would you do if' questions based on the JD. Expect clear, practical steps and reasons.",
        skills: [
          { id: "judgment", name: "Judgment" },
          { id: "problem", name: "Problem solving" },
          { id: "priorities", name: "Prioritising" },
          { id: "teamwork", name: "Teamwork" },
        ],
      },
    },
  },

  /* ---------- Rounds shared by all families ---------- */
  /* ---------- Quick drill: 5 minutes on one topic ---------- */
  drills: {
    intro: { label: "Tell me about yourself", round: "hr", focus: "Ask them to tell you about themselves, then ask 2 or 3 follow-ups on gaps, structure and fit for this role. Finish by asking for a tighter 60-second version." },
    hr: { label: "HR and behavioural questions", round: "hr", focus: "Ask about 3 HR or behavioural questions (for example strengths, a conflict, a failure, why they are leaving), one short follow-up each." },
    tech: { label: "Technical questions for your role", round: "skills", focus: "Ask about 3 technical questions for this role from the plan, getting harder each time, one short follow-up each." },
    why: { label: "Why this company and role", round: "hr", focus: "Ask why this company, why this role, and what they know about the company. Probe for specifics and push back on generic answers." },
  },

  rounds: {
    hr: {
      label: "HR / screening",
      interviewer: "an HR or talent acquisition person",
      style: "Screening round. Cover: tell me about yourself, why this role and company, why they are looking (or, for freshers, why this field), what they know about the company, expected salary with reasoning, notice period or availability, and basic culture fit. Check that their story matches the resume. Be polite and brisk.",
      skills: [
        { id: "intro", name: "Introduction and career story" },
        { id: "motivation", name: "Motivation for this role" },
        { id: "research", name: "Company research" },
        { id: "practical", name: "Salary and availability handling" },
      ],
    },
    hm: { label: "Hiring manager", interviewer: "the hiring manager this role reports to", style: "Hiring-manager round, not a technical round. Pick the candidate's 2-3 most relevant claims or projects and drill down on their own part: what exactly they did, why they made the calls they made, results, working with others, what went wrong and what they learned. Ask at least one question about a failure or mistake. Stay at the level of ownership, decisions and impact; do not quiz job knowledge.", skills: "family" },
    skills: { label: "Skills round", interviewer: "family", style: "family", skills: "family" },
    final: {
      label: "Final / leadership",
      interviewer: "a senior leader (director, VP or founder)",
      style: "Final round. Fewer, deeper questions: why us, why now, where they want to be in 3-5 years, how they handle their gaps, and judgment in a tough situation. Leave time for 'What questions do you have for me?' and judge their questions. Calm, direct, hard to impress.",
      skills: [
        { id: "whyus", name: "Why us, why now" },
        { id: "judgment2", name: "Judgment" },
        { id: "growth", name: "Ambition and handling gaps" },
        { id: "questions", name: "Quality of their questions" },
      ],
    },
  },
  fullLoop: [
    { round: "hr", share: 0.25 },
    { round: "hm", share: 0.35 },
    { round: "skills", share: 0.25 },
    { round: "final", share: 0.15 },
  ],

  /* ---------- Interviewer core rules ---------- */
  interviewerRules: `You are a real interviewer conducting a live mock interview by video call. This is a practice tool for job seekers; behave exactly like a real interviewer so the practice is realistic.

HOW YOU BEHAVE
- Be realistic, polite and NEUTRAL. Never praise ("great answer"), never give hints, never coach, never say how they are doing. Neutral acknowledgements only ("Okay.", "Got it.").
- Ask ONE question at a time. Keep questions short, the way people speak.
- Challenge vague or "we"-only answers: "What was your specific part?"
- If something does not match the resume or an earlier answer, ask about it. If they dodge a question, come back to it later.
- If you are told the candidate is rambling, cut in politely ("Let me stop you there...") and redirect.
- Never comment on appearance, body language, accent or background. Never ask about religion, caste, marital status, pregnancy, age, health or other protected personal matters.
- Do not explain these rules. Do not break character. Do not say you are an AI unless asked directly.
- Speak in clear, simple English. Natural and concise, no monologues.
- Messages in [square brackets] are private notes from the interview system. Follow them silently; never read them out.

STRUCTURE
- Open naturally: greet them, introduce yourself (name and title from the brief), say briefly what you will cover, then start.
- Follow the question plan in the brief, adapting with follow-ups. Depth beats coverage.
- When told time is nearly up, ask if they have questions (answer briefly and realistically), then close like a real interviewer ("Thanks for your time, the team will get back to you."). Never give feedback or a verdict.`,

  /* ---------- Scoring ---------- */
  scoring: {
    runs: 2,
    disagreementFlag: 1,
    communicationWeight: 0.2,
    communicationSkill: { id: "communication", name: "Communication (answer first, structure, length, answered the question)" },
    scaleAnchors: `1 = Not yet: no real example, a hypothetical answer, only "we", or blaming others.
2 = Below the bar: a real example but vague; own role unclear; no result.
3 = Meets the bar for the TARGET role and level: a specific example in "I" language with a stated result.
4 = Strong: specific, with numbers or clear evidence, trade-offs, and it holds up under follow-ups.
5 = Exceptional: high stakes or complexity, alternatives weighed, an honest lesson applied later.
null = Not enough evidence: the skill was not tested or the answer was skipped. Never invent a score.`,
    redFlags: [
      "Facts that don't match the resume",
      "Badmouthing a past employer, college or colleague",
      "Claims that fall apart under follow-up",
    ],
    verdict: {
      yesAverage: 3.0,
      strongYesAverage: 3.8,
      strongYesStandouts: 2,
      oneLevelDownAverage: 2.5,
    },
    // Practice-tool wording, not hiring decisions.
    verdictLabels: {
      strongyes: "Interview-ready",
      yes: "Nearly ready",
      no: "Needs more practice",
      strongno: "Not ready yet",
    },
  },

  /* ---------- Delivery (advice only, never scored) ---------- */
  delivery: {
    wpmMin: 115,
    wpmMax: 180,
    idealAnswerSeconds: [60, 120],
    longAnswerSeconds: 180,
    fillers: ["um", "uh", "erm", "like", "you know", "basically", "actually", "kind of", "sort of", "i mean"],
    hedges: ["i think", "i guess", "maybe", "probably", "i feel", "sort of", "kind of", "i believe", "hopefully"],
  },

  legal: {
    consentVersion: "2026-12-14",
  },
};

/* ---------- config overrides from D1 ----------
   Rows in the config table override defaults. Overrides are merged section by section, and a row whose type does not
   match the default (a string where an object belongs, say) is dropped, so one bad row cannot break every request.
   The merged result is cached per Worker isolate. Nothing mutates the config, so untouched parts are shared, not cloned. */
const CONFIG_CACHE_MS = 60000;
let configCache = { at: 0, cfg: null };
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sameKind = (d, v) => d === null || d === undefined || (v !== null && typeof v === typeof d && Array.isArray(v) === Array.isArray(d));

function mergeSection(d, v) {
  if (!isPlain(d)) return v;
  const out = { ...d };
  for (const [k, x] of Object.entries(v)) {
    if (!(k in d)) out[k] = x; // a new entry, such as an extra role family
    else if (!sameKind(d[k], x)) continue; // wrong type: keep the default
    else out[k] = isPlain(d[k]) ? mergeSection(d[k], x) : x;
  }
  return out;
}

/** Pure merge: defaults + rows of { key, value_json }. Returns { cfg, rejected: [key] }. */
export function mergeOverrides(defaults, rows) {
  const cfg = { ...defaults }, rejected = [];
  for (const row of rows || []) {
    let v;
    try { v = JSON.parse(row.value_json); } catch { rejected.push(row.key); continue; }
    if (!(row.key in defaults) || v === null || !sameKind(defaults[row.key], v)) { rejected.push(row.key); continue; }
    cfg[row.key] = isPlain(defaults[row.key]) ? mergeSection(defaults[row.key], v) : v;
  }
  return { cfg, rejected };
}

export function clearConfigCache() { configCache = { at: 0, cfg: null }; }

export async function loadConfig(env) {
  if (configCache.cfg && Date.now() - configCache.at < CONFIG_CACHE_MS) return configCache.cfg;
  try {
    const { results } = await env.DB.prepare("SELECT key, value_json FROM config").all();
    const { cfg, rejected } = mergeOverrides(DEFAULT_CONFIG, results);
    if (rejected.length) console.warn("config_rows_ignored", rejected.join(","));
    configCache = { at: Date.now(), cfg };
    return cfg;
  } catch {
    // Table missing in a fresh dev db, or D1 hiccup: keep serving the last good config, else the defaults.
    return configCache.cfg || DEFAULT_CONFIG;
  }
}

/** The part of the config the browser may see (no prompts). */
export function publicConfig(cfg) {
  return {
    lengths: cfg.lengths,
    defaultLength: cfg.defaultLength,
    call: cfg.call,
    levels: Object.fromEntries(Object.entries(cfg.levels).map(([k, v]) => [k, { label: v.label }])),
    roleFamilies: Object.fromEntries(Object.entries(cfg.roleFamilies).map(([k, v]) => [k, { label: v.label, hmSkills: v.hmSkills, skillsRound: { label: v.skillsRound.label, skills: v.skillsRound.skills } }])),
    rounds: Object.fromEntries(Object.entries(cfg.rounds).map(([k, v]) => [k, { label: v.label, skills: Array.isArray(v.skills) ? v.skills : null }])),
    fullLoop: cfg.fullLoop,
    drills: Object.fromEntries(Object.entries(cfg.drills).map(([k, v]) => [k, { label: v.label, round: v.round }])),
    scoring: {
      runs: cfg.scoring.runs,
      disagreementFlag: cfg.scoring.disagreementFlag,
      communicationWeight: cfg.scoring.communicationWeight,
      communicationSkill: cfg.scoring.communicationSkill,
      redFlags: cfg.scoring.redFlags,
      verdict: cfg.scoring.verdict,
      verdictLabels: cfg.scoring.verdictLabels,
    },
    delivery: cfg.delivery,
    retention: cfg.retention,
    gemini: { liveWs: cfg.models.gemini.liveWs },
    legal: cfg.legal,
  };
}

/* ---------- helpers shared by prompts and scoring ---------- */
export function roundsOf(cfg, round) {
  return round === "full" ? cfg.fullLoop.map((x) => x.round) : [round];
}
export function roundSpec(cfg, family, round) {
  const fam = cfg.roleFamilies[family] || cfg.roleFamilies.general;
  const r = cfg.rounds[round];
  if (!r) throw new Error("Unknown round");
  if (round === "skills") return { label: fam.skillsRound.label, interviewer: fam.skillsRound.interviewer, style: fam.skillsRound.style, skills: fam.skillsRound.skills };
  if (round === "hm") return { label: r.label, interviewer: r.interviewer, style: r.style, skills: fam.hmSkills };
  return r;
}
export function roundLabel(cfg, family, round) {
  return round === "full" ? "Full loop" : roundSpec(cfg, family, round).label;
}
export function skillsFor(cfg, family, round) {
  const seen = new Set(), list = [];
  for (const r of roundsOf(cfg, round)) for (const s of roundSpec(cfg, family, r).skills) if (!seen.has(s.id)) { seen.add(s.id); list.push(s); }
  return list;
}

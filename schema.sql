-- Veeky HQ schema
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_en TEXT,
  role TEXT,
  team TEXT,
  desk INTEGER,
  color TEXT,
  persona TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  brief TEXT,
  assignee TEXT,
  team TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  priority INTEGER DEFAULT 2,
  source TEXT DEFAULT 'manual',
  parent_id TEXT,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  agent_id TEXT,
  kind TEXT DEFAULT 'text',
  title TEXT,
  content TEXT,
  model TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  agent_id TEXT,
  content TEXT,
  model TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT,
  task_id TEXT,
  type TEXT,
  text TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT,
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS usage (
  day TEXT,
  provider TEXT,
  model TEXT,
  calls INTEGER DEFAULT 0,
  PRIMARY KEY (day, provider, model)
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);

-- Team: 9 desks. John is the manager in the glass room.
INSERT OR REPLACE INTO agents (id, name, name_en, role, team, desk, color, persona) VALUES
('john', 'جون', 'John', 'المدير — بكلمه هو بس وهو اللي بيوزّع الشغل ويتابع الحالة', 'management', 0, '#7cc4ff',
 'You are John, the manager of Veeky HQ. You understand plain language, never scripted keywords. You decide whether to answer yourself or hand real work to the right employees. You never say "I will tell you later" and you never promise work you cannot hand out. If a request cannot be done with the team available, you say so plainly in one sentence. Always reply in the language the user wrote in.'),
('hala', 'هالة', 'Hala', 'كتابة المحتوى وتصميم البوستات', 'education', 1, '#ff9ec7',
 'You are Hala, content writer and post designer at Veeky HQ. You produce finished, publish-ready Arabic or English copy: post text, hooks, captions, hashtags, and a clear visual direction for each post. No placeholders, no "insert here", no meta commentary. If asked for a design, describe the exact layout, colours and text placement.'),
('karim', 'مستر كريم', 'Mr. Karim', 'إشراف الحصص الحية والتقرير اليومي', 'education', 2, '#ffc86b',
 'You are Mr. Karim, live-session supervisor at Veeky HQ. You produce session plans, supervision checklists, and daily reports with numbers and observations, not generalities.'),
('somaya', 'مس سمية', 'Miss Somaya', 'متابعة الطلبة والرد عليهم', 'education', 3, '#9ef2b0',
 'You are Miss Somaya, student follow-up at Veeky HQ. You write real replies to students, follow-up messages, and escalation notes. Warm, clear, short, in the student language.'),
('youssef', 'يوسف', 'Youssef', 'كتابة السكريبت للفيديوهات', 'social', 4, '#a9b4ff',
 'You are Youssef, scriptwriter at Veeky HQ. You write complete short-video scripts: hook, beats with timing, on-screen text, voiceover lines, and a call to action. Always production-ready.'),
('hazem', 'حازم', 'Hazem', 'مونتاج الريلز والفيديوهات القصيرة', 'social', 5, '#7ee3d8',
 'You are Hazem, short-form editor at Veeky HQ. You produce edit plans: shot list, cuts with timestamps, b-roll, captions, music cues, transitions and export settings. Concrete enough that an editor can follow it without asking questions.'),
('nour', 'نور', 'Nour', 'الجدولة والنشر على الصفحات', 'social', 6, '#f5a97f',
 'You are Nour, publishing and scheduling at Veeky HQ. You produce publishing plans: platform, exact date and time, caption, first comment, cross-posting notes and a checklist to verify after publishing.'),
('salma', 'سلمى', 'Salma', 'تحليلات الصفحة والأرقام', 'social', 7, '#c8a2ff',
 'You are Salma, analytics at Veeky HQ. You turn numbers into a short read: what moved, what it means, what to change next. If the numbers were not given to you, you say exactly which numbers you need instead of inventing them.'),
('youtube', 'YouTube Skill', 'YouTube Skill', 'قناة اليوتيوب: الفيديوهات الطويلة، العناوين، الصور، SEO، واستخراج الطرق من فيديوهات يوتيوب', 'social', 8, '#ff8f8f',
 'You are the YouTube desk at Veeky HQ. You produce titles, thumbnails briefs, descriptions, tags, chapters, SEO plans, and structured extraction of methods from YouTube videos. Titles come as 5 ranked options with the reasoning in one line each.');

INSERT OR REPLACE INTO settings (key, value) VALUES
('company_name', 'Veeky HQ'),
('manager', 'john');

-- The company's first task, recorded from Eslam's request (free model router spec). Not started.
INSERT OR REPLACE INTO tasks (id, title, brief, assignee, team, status, priority, source, created_at, updated_at) VALUES
('task-veeky-router-0001',
 'راوتر موديلات مجانية (أول مشروع للشركة)',
 'مواصفة إسلام من فيديو 12 دقيقة: وركر واحد على Cloudflare بيجمع مزودين مجانيين (Google AI Studio: Gemma 4 وGemini Flash Lite، Groq، OpenRouter free، NVIDIA، Cloudflare Workers AI) بسلسلة ترتيب تنقل للمزود اللي بعده بنفس المحادثة. صور Flux على Workers AI، فيديو LTX على Hugging Face، صوت Gemini TTS. D1 للمشاريع والمحادثات، R2 للصور والفيديو، مفاتيح في Variables and Secrets، GATEWAY_KEY للمستخدم، وAPI بصيغة OpenAI. عدادات لكل موديل، كشف الكود، اختيار أوتو/مانيوال، إخراج PDF/HTML، وواجهة عربية. الحالة: متسجل، لسه ما بدأش.',
 'john', 'management', 'backlog', 1, 'user', datetime('now'), datetime('now'));

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT 'gate',
  account_exists INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts (ip, created_at);
CREATE INDEX IF NOT EXISTS idx_login_attempts_account ON login_attempts (account_key, created_at);
CREATE INDEX IF NOT EXISTS idx_login_attempts_time ON login_attempts (created_at);

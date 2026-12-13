CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT,
  status TEXT NOT NULL,
  note TEXT,
  agent_id TEXT,
  updated_at TEXT NOT NULL
);

INSERT OR REPLACE INTO providers (id,name,kind,status,note,agent_id,updated_at) VALUES
 ('gemini','Google Gemini (AI Studio)','llm','live','key veeky-hq on AI Studio; real call OK','john',datetime('now')),
 ('groq','Groq','llm','live','key from user via vault; real call OK (gpt-oss-20b)','hala',datetime('now')),
 ('openrouter','OpenRouter','router','live','veeky.platform account; real call OK (flint)','youssef',datetime('now')),
 ('nvidia','NVIDIA build.nvidia.com','llm','live','org veeky; real call OK (mistral-large)','karim',datetime('now')),
 ('cohere','Cohere','llm','live','trial key veeky-hq; real call OK (command-a)','hazem',datetime('now')),
 ('siliconflow','SiliconFlow','llm','live','veeky.platform via Google; real call OK (Qwen2.5-7B)','somaya',datetime('now')),
 ('aihorde','AI Horde','llm','live','anonymous key 0000000000, no signup; real call OK (slow, poll)','youtube',datetime('now')),
 ('kilo','Kilo Gateway','router','blocked','no account needed but free models unavailable / return empty content',NULL,datetime('now')),
 ('requesty','Requesty','router','needs_user','signup stuck on bot check "Verifying your request"',NULL,datetime('now')),
 ('ovh','OVHcloud AI Endpoints','llm','blocked','anonymous access rate limited from our IP',NULL,datetime('now')),
 ('nebius','Nebius Token Factory','llm','pending','Google login OK; contact-details step did not advance',NULL,datetime('now'));

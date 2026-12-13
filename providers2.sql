ALTER TABLE providers ADD COLUMN capability TEXT;

UPDATE providers SET capability='text,audio' WHERE id='gemini';
UPDATE providers SET capability='text' WHERE id IN ('groq','openrouter','nvidia','cohere','siliconflow','aihorde');
UPDATE providers SET capability='text' WHERE id IN ('kilo','requesty','ovh','nebius');

INSERT OR REPLACE INTO providers (id,name,kind,status,note,agent_id,updated_at,capability) VALUES
 ('gemini-tts','Google Gemini TTS (Charon)','audio','live','same AI Studio key; real call returned PCM audio 86KB via gemini-2.5-flash-preview-tts','john',datetime('now'),'audio'),
 ('gemini-image','Google Gemini image (2.5-flash-image)','image','blocked','free tier quota limit: 0 for image generation; needs paid billing',NULL,datetime('now'),'image'),
 ('aihorde-image','AI Horde image','image','blocked','anonymous kudos 0: no available workers for anonymous requests',NULL,datetime('now'),'image');

PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE durable_schema (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			version INTEGER NOT NULL CHECK (version >= 0)
		) STRICT;
INSERT INTO durable_schema VALUES(1,1);
CREATE TABLE durable_metadata (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			next_id TEXT NOT NULL,
			next_seq INTEGER NOT NULL
		) STRICT;
INSERT INTO durable_metadata VALUES(1,'38',30);
CREATE TABLE record_ids (
			id INTEGER PRIMARY KEY,
			record_type TEXT NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document'))
		) STRICT;
INSERT INTO record_ids VALUES(1,'conversation');
INSERT INTO record_ids VALUES(2,'document');
INSERT INTO record_ids VALUES(3,'document');
INSERT INTO record_ids VALUES(4,'document');
INSERT INTO record_ids VALUES(5,'document');
INSERT INTO record_ids VALUES(6,'document');
INSERT INTO record_ids VALUES(7,'document');
INSERT INTO record_ids VALUES(8,'document');
INSERT INTO record_ids VALUES(9,'task');
INSERT INTO record_ids VALUES(10,'document');
INSERT INTO record_ids VALUES(11,'task');
INSERT INTO record_ids VALUES(12,'conversation');
INSERT INTO record_ids VALUES(13,'document');
INSERT INTO record_ids VALUES(14,'document');
INSERT INTO record_ids VALUES(15,'document');
INSERT INTO record_ids VALUES(16,'document');
INSERT INTO record_ids VALUES(17,'document');
INSERT INTO record_ids VALUES(18,'entry');
INSERT INTO record_ids VALUES(19,'submission');
INSERT INTO record_ids VALUES(20,'task');
INSERT INTO record_ids VALUES(21,'entry');
INSERT INTO record_ids VALUES(22,'entry');
INSERT INTO record_ids VALUES(23,'task');
INSERT INTO record_ids VALUES(24,'entry');
INSERT INTO record_ids VALUES(25,'task');
INSERT INTO record_ids VALUES(26,'entry');
INSERT INTO record_ids VALUES(27,'task');
INSERT INTO record_ids VALUES(28,'conversation');
INSERT INTO record_ids VALUES(29,'document');
INSERT INTO record_ids VALUES(30,'document');
INSERT INTO record_ids VALUES(31,'document');
INSERT INTO record_ids VALUES(32,'document');
INSERT INTO record_ids VALUES(33,'document');
INSERT INTO record_ids VALUES(34,'entry');
INSERT INTO record_ids VALUES(35,'submission');
INSERT INTO record_ids VALUES(36,'task');
INSERT INTO record_ids VALUES(37,'entry');
CREATE TABLE conversations (
			id INTEGER PRIMARY KEY,
			owner_conversation_id INTEGER,
			owner_task_id INTEGER,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO conversations VALUES(1,NULL,NULL,'{"id":1}');
INSERT INTO conversations VALUES(12,1,11,'{"id":12,"owner":{"conversationId":1,"taskId":11}}');
INSERT INTO conversations VALUES(28,1,27,'{"id":28,"owner":{"conversationId":1,"taskId":27}}');
CREATE TABLE entries (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			head INTEGER,
			commit_seq INTEGER NOT NULL,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO entries VALUES(18,12,NULL,7,'{"model":[{"role":"user","content":"legacy first: run the tool","timestamp":1796498630821}],"kind":"pi.user","id":18,"conversationId":12}');
INSERT INTO entries VALUES(21,12,NULL,9,'{"model":[{"role":"system","content":"","sections":{"preamble":"You are an expert coding assistant operating inside pi, a coding agent harness, as a subagent of a dynamic workflow. Your conversation context is separate. Your coding tools use the directory shown in <cwd>. Filesystem access is not restricted. You received one self-contained task from a workflow script. You cannot see the parent conversation and cannot ask follow-up questions, so work autonomously with the tools available, and end with a final answer that the workflow can use directly.","rules":"<rules>\n- Use bash for file operations like ls, rg, find\n- Use read to examine files instead of cat or sed\n- Use edit for precise changes and write only for new files or complete rewrites\n- Stay within the task you were given; do not start unrelated work\n- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>","cwd":"<cwd>\n/\n</cwd>","instructions":"<instructions>\nTask label: first\n</instructions>"},"toolsAdded":[{"name":"read","description":"Read the contents of a file. Supports text files and images (jpg, png, gif, webp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.","parameters":{"type":"object","required":["path"],"properties":{"path":{"type":"string","description":"Path to the file to read (relative or absolute)"},"offset":{"type":"number","description":"Line number to start reading from (1-indexed)"},"limit":{"type":"number","description":"Maximum number of lines to read"}}}},{"name":"write","description":"Write content to a file. Creates the file if it doesn''t exist, overwrites if it does. Automatically creates parent directories.","parameters":{"type":"object","required":["path","content"],"properties":{"path":{"type":"string","description":"Path to the file to write (relative or absolute)"},"content":{"type":"string","description":"Content to write to the file"}}}},{"name":"edit","description":"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.","parameters":{"type":"object","required":["path","edits"],"properties":{"path":{"type":"string","description":"Path to the file to edit (relative or absolute)"},"edits":{"type":"array","items":{"type":"object","required":["oldText","newText"],"properties":{"oldText":{"type":"string","description":"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call."},"newText":{"type":"string","description":"Replacement text for this targeted edit."}}},"description":"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead."}}}},{"name":"bash","description":"Execute a bash command in the current working directory. Returns combined stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.","parameters":{"type":"object","required":["command"],"properties":{"command":{"type":"string","description":"Bash command to execute"},"timeout":{"type":"number","description":"Timeout in seconds (optional, no default timeout)"}}}}],"timestamp":1796498630824}],"kind":"pi.system","id":21,"conversationId":12,"byTaskId":20}');
INSERT INTO entries VALUES(22,12,NULL,11,'{"model":[{"role":"assistant","content":[{"type":"text","text":"running the tool"},{"type":"toolCall","id":"tool:1796498630826:2wx0ur6pkdt","name":"bash","arguments":{"command":"echo legacy tool output"}}],"api":"faux:1796498630788:clrdibn6d4","provider":"faux","model":"faux-1","usage":{"input":922,"output":15,"cacheRead":0,"cacheWrite":922,"totalTokens":1859,"cost":{"input":0.922,"output":0.075,"cacheRead":0,"cacheWrite":1.1525,"total":2.1495}},"stopReason":"toolUse","timestamp":1796498630826,"durationMs":1}],"kind":"pi.assistant","id":22,"conversationId":12,"byTaskId":20}');
INSERT INTO entries VALUES(24,12,NULL,15,'{"model":[{"role":"toolResult","toolCallId":"tool:1796498630826:2wx0ur6pkdt","toolName":"bash","content":[{"type":"text","text":"legacy tool output\n"}],"isError":false,"durationMs":6,"timestamp":1796498630839}],"data":{"diagnostics":[]},"kind":"pi.tool-result","id":24,"conversationId":12,"byTaskId":23}');
INSERT INTO entries VALUES(26,12,NULL,21,'{"model":[{"role":"assistant","content":[{"type":"text","text":"first done"}],"api":"faux:1796498630788:clrdibn6d4","provider":"faux","model":"faux-1","usage":{"input":27,"output":3,"cacheRead":922,"cacheWrite":27,"totalTokens":979,"cost":{"input":0.027,"output":0.015,"cacheRead":0.0922,"cacheWrite":0.03375,"total":0.16795}},"stopReason":"stop","timestamp":1796498630842,"durationMs":0}],"kind":"pi.assistant","id":26,"conversationId":12,"byTaskId":25}');
INSERT INTO entries VALUES(34,28,NULL,26,'{"model":[{"role":"user","content":"legacy second","timestamp":1796498630845}],"kind":"pi.user","id":34,"conversationId":28}');
INSERT INTO entries VALUES(37,28,NULL,28,'{"model":[{"role":"system","content":"","sections":{"preamble":"You are an expert coding assistant operating inside pi, a coding agent harness, as a subagent of a dynamic workflow. Your conversation context is separate. Your coding tools use the directory shown in <cwd>. Filesystem access is not restricted. You received one self-contained task from a workflow script. You cannot see the parent conversation and cannot ask follow-up questions, so work autonomously with the tools available, and end with a final answer that the workflow can use directly.","rules":"<rules>\n- Use bash for file operations like ls, rg, find\n- Use read to examine files instead of cat or sed\n- Use edit for precise changes and write only for new files or complete rewrites\n- Stay within the task you were given; do not start unrelated work\n- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>","cwd":"<cwd>\n/\n</cwd>","instructions":"<instructions>\nTask label: second\n</instructions>"},"toolsAdded":[{"name":"read","description":"Read the contents of a file. Supports text files and images (jpg, png, gif, webp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.","parameters":{"type":"object","required":["path"],"properties":{"path":{"type":"string","description":"Path to the file to read (relative or absolute)"},"offset":{"type":"number","description":"Line number to start reading from (1-indexed)"},"limit":{"type":"number","description":"Maximum number of lines to read"}}}},{"name":"write","description":"Write content to a file. Creates the file if it doesn''t exist, overwrites if it does. Automatically creates parent directories.","parameters":{"type":"object","required":["path","content"],"properties":{"path":{"type":"string","description":"Path to the file to write (relative or absolute)"},"content":{"type":"string","description":"Content to write to the file"}}}},{"name":"edit","description":"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.","parameters":{"type":"object","required":["path","edits"],"properties":{"path":{"type":"string","description":"Path to the file to edit (relative or absolute)"},"edits":{"type":"array","items":{"type":"object","required":["oldText","newText"],"properties":{"oldText":{"type":"string","description":"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call."},"newText":{"type":"string","description":"Replacement text for this targeted edit."}}},"description":"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead."}}}},{"name":"bash","description":"Execute a bash command in the current working directory. Returns combined stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.","parameters":{"type":"object","required":["command"],"properties":{"command":{"type":"string","description":"Bash command to execute"},"timeout":{"type":"number","description":"Timeout in seconds (optional, no default timeout)"}}}}],"timestamp":1796498630845}],"kind":"pi.system","id":37,"conversationId":28,"byTaskId":36}');
CREATE TABLE tasks (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			kind TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'completing', 'terminal')),
			abort_requested INTEGER NOT NULL CHECK (abort_requested IN (0, 1)),
			background INTEGER NOT NULL CHECK (background IN (0, 1)),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO tasks VALUES(9,1,'"workflow.run"','running',0,0,'{"id":9,"conversationId":1,"kind":"workflow.run","version":1,"input":{"number":1,"script":"export const meta = { name: ''legacy'', description: ''Saved mid-flight by Pi 1.3.0'' }\nconst first = await agent(''legacy first: run the tool'', { label: ''first'' })\nconst second = await agent(''legacy second'', { label: ''second'' })\nreturn { first, second }","scriptHash":"bb8ab206634dd4c1","cwd":"/","maxAgents":500,"route":{"provider":"faux","modelId":"faux-1","thinkingLevel":"off"},"reuse":false},"background":false,"abortRequested":false,"state":{"status":"running","checkpoint":{"phase":"run","agents":{"a6dc4cf6b2060fba51f5fca2.1":11,"f5c9689c487e9c0cb2bb31dd.1":27},"reused":{},"routes":{}}},"startedAt":1796498630814}');
INSERT INTO tasks VALUES(11,1,'"workflow.agent"','terminal',0,0,'{"id":11,"conversationId":1,"kind":"workflow.agent","version":1,"input":{"attemptId":9,"key":"a6dc4cf6b2060fba51f5fca2.1","prompt":"legacy first: run the tool","label":"first","instructions":"Task label: first","route":{"provider":"faux","modelId":"faux-1","thinkingLevel":"off"},"cwd":"/"},"owner":9,"background":false,"abortRequested":false,"state":{"status":"terminal","outcome":{"status":"completed","result":{"value":"first done","usage":{"input":949,"output":18,"cacheRead":922,"cacheWrite":949,"totalTokens":2838,"cost":{"input":0.9490000000000001,"output":0.09,"cacheRead":0.0922,"cacheWrite":1.18625,"total":2.31745}},"conversationId":12}}},"startedAt":1796498630819,"endedAt":1796498630843}');
INSERT INTO tasks VALUES(20,12,'"pi.generation"','terminal',0,0,'{"id":20,"conversationId":12,"kind":"pi.generation","version":1,"input":{},"background":false,"abortRequested":false,"state":{"status":"terminal","outcome":{"status":"completed","result":{"entryId":22}}},"startedAt":1796498630822,"endedAt":1796498630840}');
INSERT INTO tasks VALUES(23,12,'"pi.tool"','terminal',0,0,'{"id":23,"conversationId":12,"kind":"pi.tool","version":2,"input":{"kind":"model","assistant":22,"callId":"tool:1796498630826:2wx0ur6pkdt"},"owner":20,"background":false,"abortRequested":false,"state":{"status":"terminal","outcome":{"status":"completed","result":{"kind":"model","entryId":24}}},"startedAt":1796498630828,"endedAt":1796498630839}');
INSERT INTO tasks VALUES(25,12,'"pi.generation"','terminal',0,0,'{"id":25,"conversationId":12,"kind":"pi.generation","version":1,"input":{},"background":false,"abortRequested":false,"state":{"status":"terminal","outcome":{"status":"completed","result":{"entryId":26}}},"startedAt":1796498630841,"endedAt":1796498630842}');
INSERT INTO tasks VALUES(27,1,'"workflow.agent"','running',0,0,'{"id":27,"conversationId":1,"kind":"workflow.agent","version":1,"input":{"attemptId":9,"key":"f5c9689c487e9c0cb2bb31dd.1","prompt":"legacy second","label":"second","instructions":"Task label: second","route":{"provider":"faux","modelId":"faux-1","thinkingLevel":"off"},"cwd":"/"},"owner":9,"background":false,"abortRequested":false,"state":{"status":"running","checkpoint":{"phase":"run","conversationId":28,"nudges":0}},"startedAt":1796498630844}');
INSERT INTO tasks VALUES(36,28,'"pi.generation"','running',0,0,'{"id":36,"conversationId":28,"kind":"pi.generation","version":1,"input":{},"background":false,"abortRequested":false,"state":{"status":"running","checkpoint":{"phase":"request","attempt":1,"model":{"provider":"faux","modelId":"faux-1"},"thinkingLevel":"off","streamOptions":{},"cutoff":37}},"startedAt":1796498630845}');
CREATE TABLE submissions (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			request_id TEXT,
			status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO submissions VALUES(19,12,'"workflow.agent:11"','done','{"conversationId":12,"requestId":"workflow.agent:11","type":"input","status":"done","entry":18,"id":19,"answer":26}');
INSERT INTO submissions VALUES(35,28,'"workflow.agent:27"','placed','{"conversationId":28,"requestId":"workflow.agent:27","type":"input","status":"placed","entry":34,"id":35}');
CREATE TABLE documents (
			id INTEGER PRIMARY KEY,
			kind TEXT NOT NULL,
			family INTEGER NOT NULL CHECK (family IN (0, 1)),
			key_value TEXT NOT NULL,
			scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
			owner_id INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			retired_at INTEGER,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO documents VALUES(2,'"pi.live"',0,'""','conversation',1,1,NULL,'{"id":2,"kind":"pi.live","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(3,'"pi.inbox"',0,'""','conversation',1,1,NULL,'{"id":3,"kind":"pi.inbox","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(4,'"pi.usage"',0,'""','conversation',1,1,NULL,'{"id":4,"kind":"pi.usage","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(5,'"pi.provider"',0,'""','conversation',1,1,NULL,'{"id":5,"kind":"pi.provider","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(6,'"pi.agent"',0,'""','conversation',1,1,NULL,'{"id":6,"kind":"pi.agent","scope":{"kind":"conversation","conversationId":1},"history":"rewindable","fork":"asOf","createdAt":1}');
INSERT INTO documents VALUES(7,'"workflow.run"',0,'""','session',0,2,NULL,'{"id":7,"kind":"workflow.run","scope":{"kind":"session"},"createdAt":2}');
INSERT INTO documents VALUES(8,'"workflow.prompt-context"',0,'""','session',0,2,NULL,'{"id":8,"kind":"workflow.prompt-context","scope":{"kind":"session"},"createdAt":2}');
INSERT INTO documents VALUES(10,'"workflow.attempt"',1,'"9"','session',0,2,NULL,'{"id":10,"kind":"workflow.attempt","key":"9","scope":{"kind":"session"},"createdAt":2}');
INSERT INTO documents VALUES(13,'"pi.live"',0,'""','conversation',12,6,NULL,'{"id":13,"kind":"pi.live","scope":{"kind":"conversation","conversationId":12},"history":"latest","fork":"initial","createdAt":6}');
INSERT INTO documents VALUES(14,'"pi.inbox"',0,'""','conversation',12,6,NULL,'{"id":14,"kind":"pi.inbox","scope":{"kind":"conversation","conversationId":12},"history":"latest","fork":"initial","createdAt":6}');
INSERT INTO documents VALUES(15,'"pi.usage"',0,'""','conversation',12,6,NULL,'{"id":15,"kind":"pi.usage","scope":{"kind":"conversation","conversationId":12},"history":"latest","fork":"initial","createdAt":6}');
INSERT INTO documents VALUES(16,'"pi.provider"',0,'""','conversation',12,6,NULL,'{"id":16,"kind":"pi.provider","scope":{"kind":"conversation","conversationId":12},"history":"latest","fork":"initial","createdAt":6}');
INSERT INTO documents VALUES(17,'"pi.agent"',0,'""','conversation',12,6,NULL,'{"id":17,"kind":"pi.agent","scope":{"kind":"conversation","conversationId":12},"history":"rewindable","fork":"asOf","createdAt":6}');
INSERT INTO documents VALUES(29,'"pi.live"',0,'""','conversation',28,25,NULL,'{"id":29,"kind":"pi.live","scope":{"kind":"conversation","conversationId":28},"history":"latest","fork":"initial","createdAt":25}');
INSERT INTO documents VALUES(30,'"pi.inbox"',0,'""','conversation',28,25,NULL,'{"id":30,"kind":"pi.inbox","scope":{"kind":"conversation","conversationId":28},"history":"latest","fork":"initial","createdAt":25}');
INSERT INTO documents VALUES(31,'"pi.usage"',0,'""','conversation',28,25,NULL,'{"id":31,"kind":"pi.usage","scope":{"kind":"conversation","conversationId":28},"history":"latest","fork":"initial","createdAt":25}');
INSERT INTO documents VALUES(32,'"pi.provider"',0,'""','conversation',28,25,NULL,'{"id":32,"kind":"pi.provider","scope":{"kind":"conversation","conversationId":28},"history":"latest","fork":"initial","createdAt":25}');
INSERT INTO documents VALUES(33,'"pi.agent"',0,'""','conversation',28,25,NULL,'{"id":33,"kind":"pi.agent","scope":{"kind":"conversation","conversationId":28},"history":"rewindable","fork":"asOf","createdAt":25}');
CREATE TABLE document_revisions (
			document_id INTEGER NOT NULL,
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
			version INTEGER NOT NULL,
			content TEXT NOT NULL CHECK (json_valid(content)),
			PRIMARY KEY (document_id, seq)
		) STRICT;
INSERT INTO document_revisions VALUES(2,1,'base',1,'{}');
INSERT INTO document_revisions VALUES(3,1,'base',1,'{"items":[]}');
INSERT INTO document_revisions VALUES(4,1,'base',1,'{"models":{},"tools":{}}');
INSERT INTO document_revisions VALUES(5,1,'base',1,'{"sessionId":"01a247a9-a894-71eb-8f11-1c15eaeaffb0"}');
INSERT INTO document_revisions VALUES(6,1,'base',1,'{}');
INSERT INTO document_revisions VALUES(7,2,'base',1,'{"version":1,"runId":"20261205-212350-legacy-71d9","name":"legacy","description":"Saved mid-flight by Pi 1.3.0","cwd":"/","createdAt":1796498630792,"attempts":[9]}');
INSERT INTO document_revisions VALUES(8,2,'base',1,'{"contextFiles":[],"skills":"","append":""}');
INSERT INTO document_revisions VALUES(10,2,'base',1,'{"number":1,"taskId":9,"status":"running","scriptHash":"bb8ab206634dd4c1","startedAt":1796498630792,"phases":[],"logs":[],"agents":{}}');
INSERT INTO document_revisions VALUES(10,4,'delta',1,'[["s",["profileRoutes"],{}],["s",["agents","a6dc4cf6b2060fba51f5fca2.1"],{"key":"a6dc4cf6b2060fba51f5fca2.1","index":1,"label":"first","model":"faux/faux-1","thinkingLevel":"off","prompt":"legacy first: run the tool","status":"queued","taskId":11}]]');
INSERT INTO document_revisions VALUES(14,6,'base',1,'{"items":[]}');
INSERT INTO document_revisions VALUES(16,6,'base',1,'{"sessionId":"01a247a9-a8a4-71eb-8f11-1c170892efab"}');
INSERT INTO document_revisions VALUES(17,6,'base',1,'{"model":{"provider":"faux","modelId":"faux-1"},"thinkingLevel":"off","extensions":["coding-tools","workflow.subagent"],"instructions":"Task label: first","cwd":"/"}');
INSERT INTO document_revisions VALUES(10,6,'delta',1,'[["s",["agents","a6dc4cf6b2060fba51f5fca2.1","status"],"running"],["s",["agents","a6dc4cf6b2060fba51f5fca2.1","conversationId"],12],["s",["agents","a6dc4cf6b2060fba51f5fca2.1","startedAt"],1796498630820]]');
INSERT INTO document_revisions VALUES(13,21,'base',1,'{}');
INSERT INTO document_revisions VALUES(15,21,'base',1,'{"models":{"faux/faux-1":{"input":949,"output":18,"cacheRead":922,"cacheWrite":949,"totalTokens":2838,"cost":{"input":0.9490000000000001,"output":0.09,"cacheRead":0.0922,"cacheWrite":1.18625,"total":2.31745}}},"tools":{}}');
INSERT INTO document_revisions VALUES(10,22,'delta',1,'[["s",["agents","a6dc4cf6b2060fba51f5fca2.1","endedAt"],1796498630843],["s",["agents","a6dc4cf6b2060fba51f5fca2.1","usage"],{"input":949,"output":18,"cacheRead":922,"cacheWrite":949,"totalTokens":2838,"cost":{"input":0.9490000000000001,"output":0.09,"cacheRead":0.0922,"cacheWrite":1.18625,"total":2.31745}}],["s",["agents","a6dc4cf6b2060fba51f5fca2.1","status"],"done"],["s",["agents","a6dc4cf6b2060fba51f5fca2.1","preview"],"first done"]]');
INSERT INTO document_revisions VALUES(10,23,'delta',1,'[["s",["agents","f5c9689c487e9c0cb2bb31dd.1"],{"key":"f5c9689c487e9c0cb2bb31dd.1","index":2,"label":"second","model":"faux/faux-1","thinkingLevel":"off","prompt":"legacy second","status":"queued","taskId":27}]]');
INSERT INTO document_revisions VALUES(30,25,'base',1,'{"items":[]}');
INSERT INTO document_revisions VALUES(31,25,'base',1,'{"models":{},"tools":{}}');
INSERT INTO document_revisions VALUES(32,25,'base',1,'{"sessionId":"01a247a9-a8bc-71eb-8f11-1c19ec623fde"}');
INSERT INTO document_revisions VALUES(33,25,'base',1,'{"model":{"provider":"faux","modelId":"faux-1"},"thinkingLevel":"off","extensions":["coding-tools","workflow.subagent"],"instructions":"Task label: second","cwd":"/"}');
INSERT INTO document_revisions VALUES(10,25,'delta',1,'[["s",["agents","f5c9689c487e9c0cb2bb31dd.1","status"],"running"],["s",["agents","f5c9689c487e9c0cb2bb31dd.1","conversationId"],28],["s",["agents","f5c9689c487e9c0cb2bb31dd.1","startedAt"],1796498630844]]');
INSERT INTO document_revisions VALUES(29,26,'base',1,'{"run":{"taskId":36,"inputs":[35]}}');
INSERT INTO document_revisions VALUES(29,29,'delta',1,'[["s",["generation"],{"attempt":1}]]');
CREATE INDEX conversations_by_owner_conversation ON conversations (owner_conversation_id, id);
CREATE INDEX conversations_by_owner_task ON conversations (owner_task_id, id);
CREATE INDEX entries_by_conversation ON entries (conversation_id, id DESC);
CREATE INDEX entry_heads_by_conversation ON entries (conversation_id, id DESC) WHERE head IS NOT NULL;
CREATE INDEX tasks_by_status ON tasks (status, id);
CREATE INDEX tasks_by_conversation ON tasks (conversation_id, id);
CREATE INDEX tasks_by_kind ON tasks (kind, id);
CREATE INDEX tasks_by_abort_requested ON tasks (abort_requested, id);
CREATE INDEX tasks_by_background ON tasks (background, id);
CREATE INDEX submissions_by_request ON submissions (conversation_id, request_id);
CREATE INDEX submissions_by_conversation ON submissions (conversation_id, id);
CREATE INDEX submissions_by_status ON submissions (status, id);
CREATE INDEX documents_by_address
			ON documents (kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);
CREATE INDEX documents_by_scope ON documents (scope_kind, owner_id, id);
CREATE INDEX documents_by_scope_kind ON documents (scope_kind, owner_id, kind, id);
CREATE INDEX document_revisions_by_kind ON document_revisions (document_id, kind, seq DESC);
COMMIT;

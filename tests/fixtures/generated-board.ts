import type { AppFiles, PublicMessagePart } from "@/types"

// Captured from a real generation turn via /api/chat and /api/projects/$id/versions.
export const GENERATED_BOARD: {
  title: string
  prompt: string
  summary: string
  assistantParts: PublicMessagePart[]
  files: AppFiles
} = {
  title: "三栏任务看板",
  prompt:
    "创建三栏任务看板，支持新增、删除任务和切换状态。点击任务进入详情，能添加备注并返回看板。",
  summary:
    "创建三栏任务看板，支持新增、删除任务与状态切换，点击任务进入详情页添加备注并返回。",
  assistantParts: [
    {
      type: "data-plan",
      data: {
        intent: "create",
        steps: [
          "搭建三栏任务看板布局与状态列",
          "实现新增、删除任务及切换状态",
          "增加任务详情页，支持添加备注并返回",
        ],
      },
    },
    {
      type: "data-tool",
      data: {
        toolName: "writeApp",
        toolCallId: "22459d75-1aaf-41fc-8a15-5c24a88c1e19",
        state: "done",
      },
    },
  ],
  files: {
    "App.jsx": `const STATUSES = [
  { key: 'todo', label: '待办' },
  { key: 'doing', label: '进行中' },
  { key: 'done', label: '已完成' },
];

function useAppState(key, initial) {
  const [value, setValue] = React.useState(() => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : initial;
    } catch (e) {
      return initial;
    }
  });
  const update = (next) => {
    setValue((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      try {
        window.localStorage.setItem(key, JSON.stringify(resolved));
      } catch (e) {
        /* ignore */
      }
      return resolved;
    });
  };
  return [value, update];
}

function TaskCard({ task, onOpen, onDelete, onMove }) {
  return (
    <li className="task-card">
      <button type="button" className="task-card__main" onClick={() => onOpen(task.id)}>
        <span className="task-card__title">{task.title}</span>
        <span className="task-card__meta">备注 {task.notes.length} 条</span>
      </button>
      <div className="task-card__actions">
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => onMove(task.id, -1)}
          disabled={STATUSES[0].key === task.status}
        >
          ← 后退
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => onMove(task.id, 1)}
          disabled={STATUSES[STATUSES.length - 1].key === task.status}
        >
          前进 →
        </button>
        <button type="button" className="btn btn--danger" onClick={() => onDelete(task.id)}>
          删除
        </button>
      </div>
    </li>
  );
}

function BoardPage({ tasks, route, navigate, addTask, deleteTask, moveTask }) {
  const [title, setTitle] = React.useState('');

  const submit = (e) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return;
    addTask(trimmed);
    setTitle('');
  };

  return (
    <main className="board">
      <header className="board__header">
        <h1>任务看板</h1>
        <span className="board__count">共 {tasks.length} 个任务</span>
      </header>

      <form className="add-form" onSubmit={submit}>
        <input
          className="add-form__input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="输入任务标题后回车新增"
          maxLength={80}
        />
        <button type="submit" className="btn btn--primary" disabled={!title.trim()}>
          新增任务
        </button>
      </form>

      <div className="columns">
        {STATUSES.map((status) => {
          const list = tasks.filter((t) => t.status === status.key);
          return (
            <section key={status.key} className={'column column--' + status.key}>
              <h2 className="column__title">
                {status.label}
                <span className="column__badge">{list.length}</span>
              </h2>
              {list.length === 0 ? (
                <p className="column__empty">暂无任务</p>
              ) : (
                <ul className="column__list">
                  {list.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      onOpen={(id) => navigate('detail', id)}
                      onDelete={deleteTask}
                      onMove={moveTask}
                    />
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
      {route.name === 'detail' && !tasks.some((t) => t.id === route.id) ? (
        <p className="hint">该任务已不存在。</p>
      ) : null}
    </main>
  );
}

function TaskDetailPage({ task, onBack, onAddNote, onDeleteNote, onStatusChange, onDelete }) {
  const [note, setNote] = React.useState('');

  const submit = (e) => {
    e.preventDefault();
    const trimmed = note.trim();
    if (!trimmed) return;
    onAddNote(task.id, trimmed);
    setNote('');
  };

  const statusLabel = (STATUSES.find((s) => s.key === task.status) || STATUSES[0]).label;

  return (
    <main className="detail">
      <button type="button" className="btn btn--ghost detail__back" onClick={onBack}>
        ← 返回看板
      </button>

      <header className="detail__header">
        <h1>{task.title}</h1>
        <span className={'tag tag--' + task.status}>{statusLabel}</span>
      </header>

      <div className="detail__status">
        {STATUSES.map((s) => (
          <button
            key={s.key}
            type="button"
            className={'btn ' + (s.key === task.status ? 'btn--primary' : 'btn--ghost')}
            onClick={() => onStatusChange(task.id, s.key)}
          >
            {s.label}
          </button>
        ))}
      </div>

      <section className="notes">
        <h2 className="notes__title">备注（{task.notes.length}）</h2>
        <form className="note-form" onSubmit={submit}>
          <textarea
            className="note-form__input"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="记录一条备注…"
            rows={3}
            maxLength={300}
          />
          <button type="submit" className="btn btn--primary" disabled={!note.trim()}>
            添加备注
          </button>
        </form>

        {task.notes.length === 0 ? (
          <p className="hint">还没有备注。</p>
        ) : (
          <ul className="notes__list">
            {task.notes.map((n) => (
              <li key={n.id} className="note">
                <p className="note__text">{n.text}</p>
                <div className="note__foot">
                  <span className="note__time">{new Date(n.createdAt).toLocaleString()}</span>
                  <button
                    type="button"
                    className="btn btn--danger btn--small"
                    onClick={() => onDeleteNote(task.id, n.id)}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <button type="button" className="btn btn--danger detail__delete" onClick={() => onDelete(task.id)}>
        删除此任务
      </button>
    </main>
  );
}

function App() {
  const [tasks, setTasks] = useAppState('kanban.tasks', []);
  const [route, setRoute] = useAppState('kanban.route', { name: 'board' });

  const navigate = (name, id) => setRoute(id ? { name, id } : { name });
  const goBoard = () => setRoute({ name: 'board' });

  const addTask = (title) => {
    const task = {
      id: 't' + Date.now() + Math.random().toString(36).slice(2, 6),
      title,
      status: STATUSES[0].key,
      notes: [],
      createdAt: Date.now(),
    };
    setTasks((prev) => [task, ...prev]);
  };

  const deleteTask = (id) => {
    setTasks((prev) => prev.filter((t) => t.id !== id));
    if (route.name === 'detail' && route.id === id) goBoard();
  };

  const moveTask = (id, delta) => {
    setTasks((prev) =>
      prev.map((t) => {
        if (t.id !== id) return t;
        const idx = STATUSES.findIndex((s) => s.key === t.status);
        const next = Math.min(STATUSES.length - 1, Math.max(0, idx + delta));
        return { ...t, status: STATUSES[next].key };
      })
    );
  };

  const setStatus = (id, status) => {
    setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, status } : t)));
  };

  const addNote = (id, text) => {
    setTasks((prev) =>
      prev.map((t) =>
        t.id === id
          ? { ...t, notes: [...t.notes, { id: 'n' + Date.now() + Math.random().toString(36).slice(2, 5), text, createdAt: Date.now() }] }
          : t
      )
    );
  };

  const deleteNote = (id, noteId) => {
    setTasks((prev) =>
      prev.map((t) => (t.id === id ? { ...t, notes: t.notes.filter((n) => n.id !== noteId) } : t))
    );
  };

  const activeTask =
    route.name === 'detail' ? tasks.find((t) => t.id === route.id) : null;

  if (route.name === 'detail') {
    if (!activeTask) {
      return (
        <div className="app">
          <p className="hint">任务不存在或已被删除。</p>
          <button type="button" className="btn btn--primary" onClick={goBoard}>
            返回看板
          </button>
        </div>
      );
    }
    return (
      <div className="app">
        <TaskDetailPage
          task={activeTask}
          onBack={goBoard}
          onAddNote={addNote}
          onDeleteNote={deleteNote}
          onStatusChange={setStatus}
          onDelete={deleteTask}
        />
      </div>
    );
  }

  return (
    <div className="app">
      <BoardPage
        tasks={tasks}
        route={route}
        navigate={navigate}
        addTask={addTask}
        deleteTask={deleteTask}
        moveTask={moveTask}
      />
    </div>
  );
}`,
    "styles.css": `* { box-sizing: border-box; }

body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  background: #f4f6fb;
  color: #1f2733;
}

.app {
  max-width: 1080px;
  margin: 0 auto;
  padding: 24px 16px 48px;
}

.board__header,
.detail__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 15px; }

.board__count { color: #6b7686; font-size: 13px; }

.add-form {
  display: flex;
  gap: 8px;
  margin: 16px 0 20px;
}

.add-form__input {
  flex: 1;
  padding: 10px 12px;
  border: 1px solid #d5dbe6;
  border-radius: 8px;
  font-size: 14px;
  background: #fff;
}

.add-form__input:focus,
.note-form__input:focus {
  outline: 2px solid #4a7cff33;
  border-color: #4a7cff;
}

.btn {
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 8px 14px;
  font-size: 13px;
  cursor: pointer;
  background: #eef1f7;
  color: #263041;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.btn:disabled { opacity: 0.45; cursor: not-allowed; }

.btn--primary { background: #3d6bff; color: #fff; }
.btn--primary:hover:not(:disabled) { background: #2f59e0; }

.btn--ghost { background: #fff; border-color: #d9dfeb; color: #3a4453; }
.btn--ghost:hover:not(:disabled) { background: #f2f5fb; }

.btn--danger { background: #fff; border-color: #f0c6c6; color: #c23838; }
.btn--danger:hover:not(:disabled) { background: #fdf0f0; }

.btn--small { padding: 4px 9px; font-size: 12px; }

.columns {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.column {
  background: #fff;
  border: 1px solid #e3e8f2;
  border-radius: 12px;
  padding: 12px;
  min-height: 180px;
}

.column--todo { border-top: 3px solid #8a94a6; }
.column--doing { border-top: 3px solid #3d6bff; }
.column--done { border-top: 3px solid #2fae76; }

.column__title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: 0 0 10px;
  color: #46505f;
}

.column__badge {
  background: #eef1f7;
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 12px;
  color: #5b6575;
}

.column__empty { color: #9aa3b2; font-size: 13px; margin: 8px 0; }

.column__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }

.task-card {
  background: #fbfcff;
  border: 1px solid #e6ebf5;
  border-radius: 10px;
  padding: 10px;
}

.task-card__main {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  width: 100%;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  text-align: left;
}

.task-card__title { font-size: 14px; font-weight: 600; color: #1f2733; word-break: break-word; }
.task-card__main:hover .task-card__title { color: #3d6bff; }
.task-card__meta { font-size: 12px; color: #8a94a6; }

.task-card__actions { display: flex; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
.task-card__actions .btn { padding: 4px 8px; font-size: 12px; }

.detail__back { margin-bottom: 14px; }
.detail__header { margin-bottom: 14px; }
.detail__header h1 { word-break: break-word; }

.tag {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  background: #eef1f7;
  color: #5b6575;
}

.tag--doing { background: #e8eeff; color: #2f59e0; }
.tag--done { background: #e4f7ee; color: #1f8a5b; }

.detail__status { display: flex; gap: 8px; margin-bottom: 22px; flex-wrap: wrap; }

.notes {
  background: #fff;
  border: 1px solid #e3e8f2;
  border-radius: 12px;
  padding: 16px;
}

.notes__title { margin: 0 0 12px; color: #46505f; }

.note-form { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }

.note-form__input {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #d5dbe6;
  border-radius: 8px;
  font-size: 14px;
  font-family: inherit;
  resize: vertical;
}

.notes__list { list-style: none; margin: 16px 0 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }

.note {
  background: #fbfcff;
  border: 1px solid #e6ebf5;
  border-radius: 10px;
  padding: 10px 12px;
}

.note__text { margin: 0 0 8px; font-size: 14px; white-space: pre-wrap; word-break: break-word; }

.note__foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

.note__time { font-size: 12px; color: #9aa3b2; }

.hint { color: #8a94a6; font-size: 13px; }

.detail__delete { margin-top: 22px; }

@media (max-width: 760px) {
  .columns { grid-template-columns: 1fr; }
}
`,
  },
}

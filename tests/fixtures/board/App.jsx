const DEFAULT_TASKS = [
  {
    id: "task-1",
    title: "整理季度产品规划",
    description: "汇总各团队关键里程碑，明确优先级与时间节点。",
    status: "done",
    priority: "high",
    notes: [
      {
        id: "note-1",
        text: "已完成初稿并与设计团队对齐核心目标。",
        createdAt: "2026-12-30 10:00",
      },
    ],
    createdAt: "2026-12-30 09:30",
  },
  {
    id: "task-2",
    title: "跟进用户访谈反馈",
    description: "梳理高频痛点，输出下一迭代的体验改进清单。",
    status: "doing",
    priority: "high",
    notes: [
      {
        id: "note-2",
        text: "已整理前 5 位核心用户访谈纪要，待补充结论。",
        createdAt: "2026-12-30 11:20",
      },
    ],
    createdAt: "2026-12-30 10:15",
  },
  {
    id: "task-3",
    title: "准备版本发布检查表",
    description: "逐项确认文案、移动端适配与上线回滚预案。",
    status: "todo",
    priority: "medium",
    notes: [],
    createdAt: "2026-12-30 13:00",
  },
]

const STATUS_COLUMNS = [
  { key: "todo", label: "待办" },
  { key: "doing", label: "进行中" },
  { key: "done", label: "已完成" },
]

const PRIORITY_LABELS = {
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级",
}

function formatNow() {
  const d = new Date()
  const pad = function (n) {
    return n < 10 ? "0" + n : "" + n
  }
  return (
    d.getFullYear() +
    "-" +
    pad(d.getMonth() + 1) +
    "-" +
    pad(d.getDate()) +
    " " +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  )
}

function resolveRoute(route, tasks) {
  if (!route || typeof route !== "object") {
    return { page: "board" }
  }
  if (route.page === "board") {
    return { page: "board" }
  }
  if (route.page === "detail") {
    if (typeof route.id !== "string" || route.id.trim().length === 0) {
      return { page: "board" }
    }
    if (!Array.isArray(tasks)) {
      return { page: "board" }
    }
    const exists = tasks.some(function (item) {
      return (
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        item.id === route.id
      )
    })
    if (exists) {
      return { page: "detail", id: route.id }
    }
    return { page: "board" }
  }
  return { page: "board" }
}

function TaskCard({ task, onOpen, onMoveStatus, onDelete }) {
  const noteCount = Array.isArray(task.notes) ? task.notes.length : 0
  const priorityLabel = PRIORITY_LABELS[task.priority] || PRIORITY_LABELS.medium

  return (
    <article className="task-card" data-task-id={task.id}>
      <div className="task-card-header">
        <span className={"priority-badge priority-" + (task.priority || "medium")}>
          {priorityLabel}
        </span>
        <button
          type="button"
          className="btn-ghost-danger"
          onClick={function () {
            onDelete(task.id)
          }}
          aria-label={"删除任务 " + task.title}
        >
          删除
        </button>
      </div>

      <button
        type="button"
        className="task-title-btn"
        onClick={function () {
          onOpen(task.id)
        }}
      >
        {task.title}
      </button>

      {task.description ? (
        <p className="task-desc">{task.description}</p>
      ) : null}

      <div className="task-meta">
        <span>备注 {noteCount} 条</span>
        <button
          type="button"
          className="btn-link"
          onClick={function () {
            onOpen(task.id)
          }}
        >
          查看详情
        </button>
      </div>

      <div className="status-switcher" role="group" aria-label="切换任务状态">
        {STATUS_COLUMNS.map(function (col) {
          const isActive = task.status === col.key
          return (
            <button
              key={col.key}
              type="button"
              className={
                isActive ? "status-pill status-pill-active" : "status-pill"
              }
              disabled={isActive}
              onClick={function () {
                onMoveStatus(task.id, col.key)
              }}
            >
              {col.label}
            </button>
          )
        })}
      </div>
    </article>
  )
}

function BoardPage({
  tasks,
  onCreateTask,
  onOpenTask,
  onMoveStatus,
  onDeleteTask,
}) {
  const [title, setTitle] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [status, setStatus] = React.useState("todo")
  const [priority, setPriority] = React.useState("medium")

  function handleSubmit(event) {
    event.preventDefault()
    const trimmedTitle = title.trim()
    if (!trimmedTitle) {
      return
    }
    onCreateTask({
      title: trimmedTitle,
      description: description.trim(),
      status: status,
      priority: priority,
    })
    setTitle("")
    setDescription("")
  }

  return (
    <div className="board-shell">
      <header className="board-header">
        <div>
          <h1 className="board-title">任务看板</h1>
          <p className="board-subtitle">
            共 {tasks.length} 项任务 · 支持状态流转、详情备注与本地持久化
          </p>
        </div>
      </header>

      <form className="task-composer" onSubmit={handleSubmit}>
        <div className="composer-row">
          <input
            type="text"
            className="text-input"
            placeholder="输入新任务标题..."
            value={title}
            onChange={function (e) {
              setTitle(e.target.value)
            }}
          />
          <select
            className="select-input"
            value={status}
            aria-label="初始状态"
            onChange={function (e) {
              setStatus(e.target.value)
            }}
          >
            {STATUS_COLUMNS.map(function (col) {
              return (
                <option key={col.key} value={col.key}>
                  {col.label}
                </option>
              )
            })}
          </select>
          <select
            className="select-input"
            value={priority}
            aria-label="优先级"
            onChange={function (e) {
              setPriority(e.target.value)
            }}
          >
            <option value="high">高优先级</option>
            <option value="medium">中优先级</option>
            <option value="low">低优先级</option>
          </select>
          <button type="submit" className="btn-primary">
            新建任务
          </button>
        </div>
        <input
          type="text"
          className="text-input"
          placeholder="可选：补充任务描述..."
          value={description}
          onChange={function (e) {
            setDescription(e.target.value)
          }}
        />
      </form>

      <main className="board-columns">
        {STATUS_COLUMNS.map(function (column) {
          const columnTasks = tasks.filter(function (task) {
            return task.status === column.key
          })
          return (
            <section
              key={column.key}
              className="board-column"
              data-column={column.key}
            >
              <div className="column-header">
                <h2 className="column-title">{column.label}</h2>
                <span className="column-count">{columnTasks.length}</span>
              </div>

              <div className="column-body">
                {columnTasks.length === 0 ? (
                  <p className="empty-column">暂无任务</p>
                ) : (
                  columnTasks.map(function (task) {
                    return (
                      <TaskCard
                        key={task.id}
                        task={task}
                        onOpen={onOpenTask}
                        onMoveStatus={onMoveStatus}
                        onDelete={onDeleteTask}
                      />
                    )
                  })
                )}
              </div>
            </section>
          )
        })}
      </main>
    </div>
  )
}

function TaskDetailPage({
  task,
  onBack,
  onMoveStatus,
  onAddNote,
  onDeleteTask,
}) {
  const [noteText, setNoteText] = React.useState("")
  const notes = Array.isArray(task.notes) ? task.notes : []
  const priorityLabel = PRIORITY_LABELS[task.priority] || PRIORITY_LABELS.medium

  function handleNoteSubmit(event) {
    event.preventDefault()
    const trimmed = noteText.trim()
    if (!trimmed) {
      return
    }
    onAddNote(task.id, trimmed)
    setNoteText("")
  }

  return (
    <div className="detail-shell">
      <div className="detail-topbar">
        <button type="button" className="btn-secondary" onClick={onBack}>
          返回看板
        </button>
        <button
          type="button"
          className="btn-danger"
          onClick={function () {
            onDeleteTask(task.id)
          }}
        >
          删除任务
        </button>
      </div>

      <article className="detail-card">
        <div className="detail-badges">
          <span className={"priority-badge priority-" + (task.priority || "medium")}>
            {priorityLabel}
          </span>
          <span className="detail-id">ID: {task.id}</span>
          {task.createdAt ? (
            <span className="detail-time">创建于 {task.createdAt}</span>
          ) : null}
        </div>

        <h1 className="detail-title">{task.title}</h1>
        <p className="detail-description">
          {task.description || "暂无任务描述。"}
        </p>

        <div className="detail-section">
          <h2 className="section-heading">当前状态</h2>
          <div className="status-switcher" role="group" aria-label="切换任务状态">
            {STATUS_COLUMNS.map(function (col) {
              const isActive = task.status === col.key
              return (
                <button
                  key={col.key}
                  type="button"
                  className={
                    isActive ? "status-pill status-pill-active" : "status-pill"
                  }
                  disabled={isActive}
                  onClick={function () {
                    onMoveStatus(task.id, col.key)
                  }}
                >
                  {col.label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="detail-section">
          <h2 className="section-heading">任务备注（{notes.length}）</h2>

          <form className="note-form" onSubmit={handleNoteSubmit}>
            <textarea
              className="note-textarea"
              rows={3}
              placeholder="记录进展、阻塞点或验收结论..."
              value={noteText}
              onChange={function (e) {
                setNoteText(e.target.value)
              }}
            />
            <div className="note-actions">
              <button type="submit" className="btn-primary">
                添加备注
              </button>
            </div>
          </form>

          {notes.length === 0 ? (
            <p className="empty-notes">还没有备注，点击上方按钮添加第一条。</p>
          ) : (
            <ul className="note-list">
              {notes.map(function (note) {
                return (
                  <li key={note.id} className="note-item">
                    <p className="note-text">{note.text}</p>
                    {note.createdAt ? (
                      <span className="note-time">{note.createdAt}</span>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </article>
    </div>
  )
}

function App() {
  const [tasks, setTasks] = useAppState("tasks", DEFAULT_TASKS)
  const [route, setRoute] = useAppState("route", { page: "board" })

  const safeTasks = Array.isArray(tasks)
    ? tasks.filter(function (item) {
        return (
          item &&
          typeof item === "object" &&
          typeof item.id === "string" &&
          item.id.trim().length > 0
        )
      })
    : []

  const activeRoute = resolveRoute(route, safeTasks)

  function handleCreateTask(input) {
    const newTask = {
      id: "task-" + Date.now() + "-" + Math.floor(Math.random() * 1000),
      title: input.title,
      description: input.description,
      status: input.status || "todo",
      priority: input.priority || "medium",
      notes: [],
      createdAt: formatNow(),
    }
    setTasks(function (prev) {
      const list = Array.isArray(prev) ? prev : []
      return [newTask].concat(list)
    })
  }

  function handleMoveStatus(taskId, nextStatus) {
    setTasks(function (prev) {
      const list = Array.isArray(prev) ? prev : []
      return list.map(function (item) {
        if (!item || item.id !== taskId) {
          return item
        }
        return Object.assign({}, item, { status: nextStatus })
      })
    })
  }

  function handleDeleteTask(taskId) {
    setTasks(function (prev) {
      const list = Array.isArray(prev) ? prev : []
      return list.filter(function (item) {
        return item && item.id !== taskId
      })
    })
    if (activeRoute.page === "detail" && activeRoute.id === taskId) {
      setRoute({ page: "board" })
    }
  }

  function handleOpenTask(taskId) {
    setRoute({ page: "detail", id: taskId })
  }

  function handleBackToBoard() {
    setRoute({ page: "board" })
  }

  function handleAddNote(taskId, text) {
    const newNote = {
      id: "note-" + Date.now() + "-" + Math.floor(Math.random() * 1000),
      text: text,
      createdAt: formatNow(),
    }
    setTasks(function (prev) {
      const list = Array.isArray(prev) ? prev : []
      return list.map(function (item) {
        if (!item || item.id !== taskId) {
          return item
        }
        const existingNotes = Array.isArray(item.notes) ? item.notes : []
        return Object.assign({}, item, {
          notes: existingNotes.concat([newNote]),
        })
      })
    })
  }

  if (activeRoute.page === "detail") {
    const currentTask = safeTasks.find(function (item) {
      return item.id === activeRoute.id
    })
    if (currentTask) {
      return (
        <TaskDetailPage
          task={currentTask}
          onBack={handleBackToBoard}
          onMoveStatus={handleMoveStatus}
          onAddNote={handleAddNote}
          onDeleteTask={handleDeleteTask}
        />
      )
    }
  }

  return (
    <BoardPage
      tasks={safeTasks}
      onCreateTask={handleCreateTask}
      onOpenTask={handleOpenTask}
      onMoveStatus={handleMoveStatus}
      onDeleteTask={handleDeleteTask}
    />
  )
}

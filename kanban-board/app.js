/**
 * Kanban Board — vanilla JavaScript, no dependencies.
 *
 * Layers:
 *   1. Storage   — thin, fault-tolerant localStorage wrapper
 *   2. Store     — single source of truth for tasks (pure state + subscriptions)
 *   3. Views     — DOM rendering, drag & drop, modals (no business logic)
 *   4. App       — controller wiring views to the store
 *
 * Everything lives inside one IIFE, so nothing leaks into the global scope.
 */
(function () {
  'use strict';

  /* =======================================================
     Config
     ======================================================= */
  const COLUMNS = Object.freeze([
    Object.freeze({ id: 'todo', title: 'Todo', emptyText: 'Nothing planned yet. Add a task to get started.' }),
    Object.freeze({ id: 'inprogress', title: 'In Progress', emptyText: 'Nothing in progress. Drag a task here to start it.' }),
    Object.freeze({ id: 'done', title: 'Done', emptyText: 'No finished tasks yet. Drop completed work here.' }),
  ]);
  const STATUSES = Object.freeze(COLUMNS.map((column) => column.id));
  const LIMITS = Object.freeze({ title: 120, description: 1000 });
  const STORAGE_KEY = 'kanban-board/v1';
  const MOTION_MS = 260;

  const reducedMotion = () =>
    typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const canAnimate = (el) => typeof el.animate === 'function' && !reducedMotion();

  /* =======================================================
     1. Storage layer
     ======================================================= */
  function createStorage(key) {
    return Object.freeze({
      key,
      load() {
        try {
          const raw = window.localStorage.getItem(key);
          return raw ? JSON.parse(raw) : null;
        } catch (error) {
          console.warn('[kanban] Could not read saved board:', error);
          return null;
        }
      },
      save(data) {
        try {
          window.localStorage.setItem(key, JSON.stringify(data));
          return true;
        } catch (error) {
          console.warn('[kanban] Could not save board:', error);
          return false;
        }
      },
    });
  }

  /* =======================================================
     2. State layer
     ======================================================= */
  function createStore(storage) {
    const listeners = new Set();
    let tasks = hydrate(storage.load());

    function hydrate(data) {
      const source = data && Array.isArray(data.tasks) ? data.tasks : [];
      const seen = new Set();
      const result = [];
      source.forEach((item) => {
        const valid =
          item &&
          typeof item.id === 'string' &&
          !seen.has(item.id) &&
          typeof item.title === 'string' &&
          item.title.trim() !== '' &&
          STATUSES.includes(item.status);
        if (!valid) return;
        seen.add(item.id);
        result.push({
          id: item.id,
          title: item.title.slice(0, LIMITS.title),
          description: typeof item.description === 'string' ? item.description.slice(0, LIMITS.description) : '',
          status: item.status,
          createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : Date.now(),
        });
      });
      return result;
    }

    function generateId() {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
      return `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function sanitize(input) {
      return {
        title: String(input.title == null ? '' : input.title).trim().slice(0, LIMITS.title),
        description: String(input.description == null ? '' : input.description).trim().slice(0, LIMITS.description),
      };
    }

    const snapshot = () => tasks.map((task) => ({ ...task }));

    function emit() {
      const state = snapshot();
      listeners.forEach((listener) => listener(state));
    }

    function commit(next, { persist = true } = {}) {
      tasks = next;
      if (persist) storage.save({ version: 1, tasks });
      emit();
    }

    function lastIndexOfStatus(list, status) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].status === status) return i;
      }
      return -1;
    }

    return Object.freeze({
      getTasks: snapshot,

      getTask(id) {
        const task = tasks.find((t) => t.id === id);
        return task ? { ...task } : null;
      },

      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },

      addTask(input) {
        const { title, description } = sanitize(input);
        if (!title) return null;
        const task = {
          id: generateId(),
          title,
          description,
          status: STATUSES.includes(input.status) ? input.status : STATUSES[0],
          createdAt: Date.now(),
        };
        commit([...tasks, task]);
        return { ...task };
      },

      updateTask(id, changes) {
        const current = tasks.find((t) => t.id === id);
        if (!current) return null;
        const { title, description } = sanitize({ ...current, ...changes });
        if (!title) return null;
        const status = STATUSES.includes(changes.status) ? changes.status : current.status;
        const updated = { ...current, title, description, status };

        if (status !== current.status) {
          // A task that changes column lands at the bottom of its new column.
          commit([...tasks.filter((t) => t.id !== id), updated]);
        } else {
          commit(tasks.map((t) => (t.id === id ? updated : t)));
        }
        return { ...updated };
      },

      deleteTask(id) {
        if (!tasks.some((t) => t.id === id)) return false;
        commit(tasks.filter((t) => t.id !== id));
        return true;
      },

      /**
       * Move a task into `status`, placed before the task `beforeId`
       * (or at the end of the column when beforeId is null).
       */
      moveTask(id, status, beforeId = null) {
        const task = tasks.find((t) => t.id === id);
        if (!task || !STATUSES.includes(status) || beforeId === id) return false;

        const rest = tasks.filter((t) => t.id !== id);
        const moved = { ...task, status };
        let index = beforeId ? rest.findIndex((t) => t.id === beforeId && t.status === status) : -1;
        if (index === -1) {
          const last = lastIndexOfStatus(rest, status);
          index = last === -1 ? rest.length : last + 1;
        }
        rest.splice(index, 0, moved);

        const unchanged = task.status === status && rest.every((t, i) => t.id === tasks[i].id);
        if (unchanged) return false;

        commit(rest);
        return true;
      },

      /** Re-read storage (e.g. after another tab changed it). */
      syncFromStorage() {
        commit(hydrate(storage.load()), { persist: false });
      },
    });
  }

  /* =======================================================
     3a. View — board, cards, drag & drop
     ======================================================= */
  function createBoardView(root) {
    const columnTemplate = document.getElementById('column-template');
    const cardTemplate = document.getElementById('card-template');
    const lists = new Map();
    const counters = new Map();
    const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

    const placeholder = document.createElement('li');
    placeholder.className = 'card-placeholder';
    placeholder.setAttribute('aria-hidden', 'true');

    let handlers = {};
    let drag = null; // { id, el }
    let pendingRects = null; // positions captured at drop time, consumed by the next render
    let hasRendered = false;

    /* ---------- Rendering ---------- */
    function mount(columns) {
      const fragment = document.createDocumentFragment();
      columns.forEach((column) => {
        const node = columnTemplate.content.firstElementChild.cloneNode(true);
        const titleId = `column-title-${column.id}`;
        node.dataset.status = column.id;
        node.setAttribute('aria-labelledby', titleId);

        const title = node.querySelector('.column__title');
        title.id = titleId;
        title.textContent = column.title;

        const addButton = node.querySelector('[data-add]');
        addButton.dataset.status = column.id;
        addButton.setAttribute('aria-label', `Add task to ${column.title}`);
        addButton.title = `Add task to ${column.title}`;

        node.querySelector('.empty-state__text').textContent = column.emptyText;

        const list = node.querySelector('.task-list');
        list.dataset.status = column.id;
        list.setAttribute('aria-label', `${column.title} tasks`);

        lists.set(column.id, list);
        counters.set(column.id, node.querySelector('.column__count'));
        fragment.append(node);
      });
      root.replaceChildren(fragment);
      attachEvents();
    }

    function createCard(task) {
      const card = cardTemplate.content.firstElementChild.cloneNode(true);
      card.dataset.id = task.id;
      card.querySelector('.card__title').textContent = task.title;

      const description = card.querySelector('.card__desc');
      if (task.description) description.textContent = task.description;
      else description.remove();

      const date = new Date(task.createdAt);
      const time = card.querySelector('.card__date');
      time.dateTime = date.toISOString();
      time.textContent = dateFormat.format(date);
      time.title = `Created ${date.toLocaleString()}`;

      card.querySelector('[data-action="edit"]').setAttribute('aria-label', `Edit "${task.title}"`);
      card.querySelector('[data-action="delete"]').setAttribute('aria-label', `Delete "${task.title}"`);
      return card;
    }

    function measure() {
      const rects = new Map();
      root.querySelectorAll('.card').forEach((card) => rects.set(card.dataset.id, card.getBoundingClientRect()));
      return rects;
    }

    /** FLIP: animate every card from its previous position to its new one. */
    function animateFrom(previous) {
      root.querySelectorAll('.card').forEach((card) => {
        if (!canAnimate(card)) return;
        const before = previous.get(card.dataset.id);

        if (!before) {
          if (hasRendered) {
            card.animate(
              [
                { opacity: 0, transform: 'translateY(8px) scale(0.97)' },
                { opacity: 1, transform: 'none' },
              ],
              { duration: MOTION_MS, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
            );
          }
          return;
        }

        const after = card.getBoundingClientRect();
        const dx = before.left - after.left;
        const dy = before.top - after.top;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;

        card.animate(
          [
            { transform: `translate(${dx}px, ${dy}px)` },
            { transform: 'none' },
          ],
          { duration: MOTION_MS, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
        );
      });
    }

    function render(tasks) {
      const previous = pendingRects || measure();
      pendingRects = null;

      const grouped = new Map(STATUSES.map((status) => [status, []]));
      tasks.forEach((task) => {
        const bucket = grouped.get(task.status);
        if (bucket) bucket.push(task);
      });

      grouped.forEach((items, status) => {
        const list = lists.get(status);
        if (!list) return;
        list.replaceChildren(...items.map(createCard));
        const counter = counters.get(status);
        counter.textContent = String(items.length);
        counter.setAttribute('aria-label', `${items.length} ${items.length === 1 ? 'task' : 'tasks'}`);
      });

      animateFrom(previous);
      hasRendered = true;
    }

    function animateRemoval(id) {
      const card = root.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
      if (!card || !canAnimate(card)) return Promise.resolve();
      const animation = card.animate(
        [
          { opacity: 1, transform: 'none' },
          { opacity: 0, transform: 'scale(0.92)' },
        ],
        { duration: 200, easing: 'ease-in', fill: 'forwards' }
      );
      return animation.finished.catch(() => undefined);
    }

    function focusCard(id) {
      const card = root.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
      if (card) card.focus({ preventScroll: false });
    }

    /* ---------- Drag & drop (native HTML5 API) ---------- */
    function getInsertBefore(list, y) {
      const cards = list.querySelectorAll('.card:not(.card--dragging)');
      for (const card of cards) {
        const box = card.getBoundingClientRect();
        if (y < box.top + box.height / 2) return card;
      }
      return null;
    }

    function setActiveColumn(column) {
      root.querySelectorAll('.column--over').forEach((el) => {
        if (el !== column) el.classList.remove('column--over');
      });
      if (column) column.classList.add('column--over');
    }

    function cleanupDrag() {
      if (drag && drag.el) drag.el.classList.remove('card--dragging');
      placeholder.remove();
      root.classList.remove('board--dragging');
      setActiveColumn(null);
      drag = null;
    }

    function onDragStart(event) {
      const card = event.target.closest && event.target.closest('.card');
      if (!card) return;

      drag = { id: card.dataset.id, el: card };
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', card.dataset.id);
      placeholder.style.height = `${card.offsetHeight}px`;
      root.classList.add('board--dragging');

      // Defer hiding the card so the browser can snapshot it as the drag image.
      window.setTimeout(() => {
        if (!drag || drag.el !== card || !card.parentNode) return;
        card.parentNode.insertBefore(placeholder, card);
        card.classList.add('card--dragging');
        setActiveColumn(card.closest('.column'));
      }, 0);
    }

    function onDragOver(event) {
      if (!drag) return;
      const column = event.target.closest('.column');
      if (!column) return;

      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setActiveColumn(column);

      const list = column.querySelector('.task-list');
      const before = getInsertBefore(list, event.clientY);
      if (before) {
        if (placeholder.nextElementSibling !== before) list.insertBefore(placeholder, before);
      } else if (placeholder.parentNode !== list || list.lastElementChild !== placeholder) {
        list.append(placeholder);
      }
    }

    function onDragLeave(event) {
      if (!drag) return;
      const column = event.target.closest('.column');
      if (column && !column.contains(event.relatedTarget)) column.classList.remove('column--over');
    }

    function onDrop(event) {
      if (!drag) return;
      const column = event.target.closest('.column');
      if (!column) return;
      event.preventDefault();

      const { id, el } = drag;
      const status = column.dataset.status;
      let beforeId = null;

      if (placeholder.parentNode) {
        let next = placeholder.nextElementSibling;
        while (next && next === el) next = next.nextElementSibling;
        beforeId = next ? next.dataset.id : null;

        // Capture the current layout so the dropped card animates from the placeholder.
        pendingRects = measure();
        pendingRects.set(id, placeholder.getBoundingClientRect());
      }

      cleanupDrag();
      if (handlers.onMove) handlers.onMove(id, status, beforeId);
      pendingRects = null;
    }

    function onDragEnd() {
      if (drag) cleanupDrag();
    }

    /* ---------- Event delegation ---------- */
    function attachEvents() {
      root.addEventListener('click', (event) => {
        const addButton = event.target.closest('[data-add]');
        if (addButton) {
          if (handlers.onAdd) handlers.onAdd(addButton.dataset.status);
          return;
        }
        const actionButton = event.target.closest('[data-action]');
        if (!actionButton) return;
        const card = actionButton.closest('.card');
        if (!card) return;
        const action = actionButton.dataset.action;
        if (action === 'edit' && handlers.onEdit) handlers.onEdit(card.dataset.id);
        if (action === 'delete' && handlers.onDelete) handlers.onDelete(card.dataset.id);
      });

      root.addEventListener('dblclick', (event) => {
        const card = event.target.closest('.card');
        if (card && !event.target.closest('button') && handlers.onEdit) handlers.onEdit(card.dataset.id);
      });

      root.addEventListener('keydown', (event) => {
        const card = event.target.closest('.card');
        if (!card || event.target !== card) return;
        if (event.key === 'Enter' && handlers.onEdit) {
          event.preventDefault();
          handlers.onEdit(card.dataset.id);
        } else if ((event.key === 'Delete' || event.key === 'Backspace') && handlers.onDelete) {
          event.preventDefault();
          handlers.onDelete(card.dataset.id);
        }
      });

      root.addEventListener('dragstart', onDragStart);
      root.addEventListener('dragover', onDragOver);
      root.addEventListener('dragleave', onDragLeave);
      root.addEventListener('drop', onDrop);
      root.addEventListener('dragend', onDragEnd);
    }

    return Object.freeze({
      mount,
      render,
      animateRemoval,
      focusCard,
      bind(nextHandlers) {
        handlers = { ...handlers, ...nextHandlers };
      },
    });
  }

  /* =======================================================
     3b. View — modal primitives
     ======================================================= */
  const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

  function createModal(el) {
    const panel = el.querySelector('.modal__panel');
    let resolver = null;
    let lastFocus = null;
    let hideTimer = null;

    function trapFocus(event) {
      const nodes = Array.from(panel.querySelectorAll(FOCUSABLE)).filter(
        (node) => !node.disabled && node.offsetParent !== null
      );
      if (!nodes.length) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(null);
      } else if (event.key === 'Tab') {
        trapFocus(event);
      }
    }

    function isOpen() {
      return !el.hidden && el.classList.contains('is-open');
    }

    function open(focusTarget) {
      if (resolver) resolver(null);
      window.clearTimeout(hideTimer);
      lastFocus = document.activeElement;

      el.hidden = false;
      document.body.classList.add('has-modal');
      document.addEventListener('keydown', onKeyDown);
      // Force a reflow so the opening transition runs.
      void el.offsetWidth;
      el.classList.add('is-open');
      (focusTarget || panel).focus();

      return new Promise((resolve) => {
        resolver = resolve;
      });
    }

    function close(result) {
      if (!isOpen()) return;
      el.classList.remove('is-open');
      document.removeEventListener('keydown', onKeyDown);
      document.body.classList.remove('has-modal');
      hideTimer = window.setTimeout(() => {
        el.hidden = true;
      }, reducedMotion() ? 0 : 220);

      if (lastFocus && document.contains(lastFocus) && typeof lastFocus.focus === 'function') {
        lastFocus.focus();
      }
      const resolve = resolver;
      resolver = null;
      if (resolve) resolve(result);
    }

    // Close when the backdrop (not the panel) is pressed.
    el.addEventListener('mousedown', (event) => {
      if (event.target === el) close(null);
    });
    el.querySelectorAll('[data-close]').forEach((button) => {
      button.addEventListener('click', () => close(null));
    });

    return Object.freeze({ open, close, isOpen });
  }

  function createTaskModal(el) {
    const modal = createModal(el);
    const form = el.querySelector('form');
    const heading = el.querySelector('[data-modal-title]');
    const submitButton = el.querySelector('[data-submit]');
    const titleInput = form.querySelector('[name="title"]');
    const descriptionInput = form.querySelector('[name="description"]');
    const statusSelect = form.querySelector('[name="status"]');
    const errorText = el.querySelector('[data-error]');
    const counter = el.querySelector('[data-counter]');

    titleInput.maxLength = LIMITS.title;
    descriptionInput.maxLength = LIMITS.description;
    COLUMNS.forEach((column) => statusSelect.add(new Option(column.title, column.id)));

    function setError(message) {
      errorText.textContent = message;
      errorText.hidden = !message;
      titleInput.setAttribute('aria-invalid', message ? 'true' : 'false');
    }

    function updateCounter() {
      counter.textContent = `${descriptionInput.value.length} / ${LIMITS.description}`;
    }

    titleInput.addEventListener('input', () => setError(''));
    descriptionInput.addEventListener('input', updateCounter);

    // Ctrl/Cmd + Enter submits from the textarea.
    descriptionInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        form.requestSubmit ? form.requestSubmit() : submitButton.click();
      }
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const title = titleInput.value.trim();
      if (!title) {
        setError('Please enter a task title.');
        titleInput.focus();
        return;
      }
      modal.close({
        title,
        description: descriptionInput.value,
        status: statusSelect.value,
      });
    });

    return Object.freeze({
      /** Resolves with { title, description, status } or null when cancelled. */
      open({ task = null, status = STATUSES[0] } = {}) {
        const editing = Boolean(task);
        heading.textContent = editing ? 'Edit task' : 'New task';
        submitButton.textContent = editing ? 'Save changes' : 'Create task';
        titleInput.value = editing ? task.title : '';
        descriptionInput.value = editing ? task.description : '';
        statusSelect.value = editing ? task.status : status;
        setError('');
        updateCounter();
        return modal.open(titleInput);
      },
    });
  }

  function createConfirmDialog(el) {
    const modal = createModal(el);
    const title = el.querySelector('[data-confirm-title]');
    const message = el.querySelector('[data-confirm-message]');
    const confirmButton = el.querySelector('[data-confirm]');
    const cancelButton = el.querySelector('[data-cancel]');

    confirmButton.addEventListener('click', () => modal.close(true));

    return Object.freeze({
      /** Resolves with true when confirmed, false otherwise. */
      ask({ heading, text, confirmLabel = 'Delete' }) {
        title.textContent = heading;
        message.textContent = text;
        confirmButton.textContent = confirmLabel;
        return modal.open(cancelButton).then((result) => result === true);
      },
    });
  }

  /* =======================================================
     4. App controller
     ======================================================= */
  function createApp() {
    const storage = createStorage(STORAGE_KEY);
    const store = createStore(storage);
    const board = createBoardView(document.getElementById('board'));
    const taskModal = createTaskModal(document.getElementById('task-modal'));
    const confirmDialog = createConfirmDialog(document.getElementById('confirm-modal'));
    const summary = document.getElementById('board-summary');
    const addButton = document.getElementById('add-task-btn');

    function renderSummary(tasks) {
      if (!tasks.length) {
        summary.textContent = 'No tasks yet';
        return;
      }
      const done = tasks.filter((task) => task.status === 'done').length;
      const percent = Math.round((done / tasks.length) * 100);
      summary.textContent = `${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} · ${done} done (${percent}%)`;
    }

    function render(tasks) {
      board.render(tasks);
      renderSummary(tasks);
    }

    async function createTask(status) {
      const values = await taskModal.open({ status });
      if (!values) return;
      const task = store.addTask(values);
      if (task) board.focusCard(task.id);
    }

    async function editTask(id) {
      const task = store.getTask(id);
      if (!task) return;
      const values = await taskModal.open({ task });
      if (!values) return;
      store.updateTask(id, values);
      board.focusCard(id);
    }

    async function deleteTask(id) {
      const task = store.getTask(id);
      if (!task) return;
      const confirmed = await confirmDialog.ask({
        heading: 'Delete task?',
        text: `"${task.title}" will be permanently removed. This can't be undone.`,
      });
      if (!confirmed) return;
      await board.animateRemoval(id);
      store.deleteTask(id);
    }

    board.mount(COLUMNS);
    board.bind({
      onAdd: createTask,
      onEdit: editTask,
      onDelete: deleteTask,
      onMove: (id, status, beforeId) => store.moveTask(id, status, beforeId),
    });

    addButton.addEventListener('click', () => createTask(STATUSES[0]));

    // Keyboard shortcut: "n" opens the new-task modal.
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'n' || event.ctrlKey || event.metaKey || event.altKey) return;
      if (document.body.classList.contains('has-modal')) return;
      const tag = event.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target.isContentEditable) return;
      event.preventDefault();
      createTask(STATUSES[0]);
    });

    // Keep multiple open tabs in sync.
    window.addEventListener('storage', (event) => {
      if (event.key === storage.key) store.syncFromStorage();
    });

    store.subscribe(render);
    render(store.getTasks());
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', createApp, { once: true });
  } else {
    createApp();
  }
})();

import React, { useEffect, useState } from 'react';

export default function App() {
  const [todos, setTodos] = useState([]);
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');

  const load = async () => setTodos(await (await fetch('/api/todos')).json());
  useEffect(() => { load(); }, []);

  const add = async (e) => {
    e.preventDefault();
    const res = await fetch('/api/todos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) });
    if (!res.ok) { setError((await res.json()).error); return; }
    setError(''); setTitle(''); load();
  };
  const toggle = async (t) => {
    await fetch(`/api/todos/${t.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ done: !t.done }) });
    load();
  };
  const remove = async (t) => { await fetch(`/api/todos/${t.id}`, { method: 'DELETE' }); load(); };

  return (
    <main>
      <h1>Todos</h1>
      <form onSubmit={add}>
        <label>New todo <input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <button type="submit">Add</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <ul>
        {todos.map((t) => (
          <li key={t.id} className={t.done ? 'done' : ''}>
            <input type="checkbox" aria-label={`Done: ${t.title}`} checked={t.done} onChange={() => toggle(t)} />
            <span>{t.title}</span>
            <button onClick={() => remove(t)} aria-label={`Delete ${t.title}`}>Delete</button>
          </li>
        ))}
      </ul>
    </main>
  );
}

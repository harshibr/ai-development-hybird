const path = require('path');
const express = require('express');
const mongoose = require('mongoose');

// There is deliberately NO default database: a missing MONGO_URL must never fall back to a real one.
const MONGO_URL = process.env.MONGO_URL;
if (!MONGO_URL) { console.error('MONGO_URL is required (use a throwaway local database)'); process.exit(1); }
const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.use(express.json());

app.get('/api/health', async (req, res) => {
  const ok = mongoose.connection.readyState === 1;
  res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'db-not-ready' });
});
app.use('/api/todos', require('./routes/todos'));

const dist = path.join(__dirname, '..', 'client', 'dist');
app.use(express.static(dist));
app.get('*', (req, res, next) => (req.path.startsWith('/api/') ? next() : res.sendFile(path.join(dist, 'index.html'))));

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'server error' }); });

mongoose.connect(MONGO_URL, { serverSelectionTimeoutMS: 30000 })
  .then(() => app.listen(PORT, '127.0.0.1', () => console.log(`listening on ${PORT}`)))
  .catch((e) => { console.error('database connection failed:', e.message); process.exit(1); });

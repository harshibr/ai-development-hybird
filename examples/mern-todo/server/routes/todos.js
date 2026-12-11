const express = require('express');
const mongoose = require('mongoose');
const Todo = require('../models/Todo');
const { cleanTitle } = require('../lib/validate');
const router = express.Router();

const asJson = (t) => ({ id: String(t._id), title: t.title, done: t.done });

router.get('/', async (req, res) => {
  const todos = await Todo.find().sort({ createdAt: 1 });
  res.json(todos.map(asJson));
});

router.post('/', async (req, res) => {
  const title = cleanTitle(req.body && req.body.title);
  if (!title) return res.status(400).json({ error: 'title is required (1-200 characters)' });
  const t = await Todo.create({ title });
  res.status(201).json(asJson(t));
});

router.patch('/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid id' });
  if (typeof (req.body || {}).done !== 'boolean') return res.status(400).json({ error: 'done must be a boolean' });
  const t = await Todo.findByIdAndUpdate(req.params.id, { done: req.body.done }, { new: true });
  if (!t) return res.status(404).json({ error: 'not found' });
  res.json(asJson(t));
});

router.delete('/:id', async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'invalid id' });
  const t = await Todo.findByIdAndDelete(req.params.id);
  if (!t) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

module.exports = router;

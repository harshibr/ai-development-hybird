# mern-todo-demo
Tiny MERN todo app. Disposable: used only to validate the aidev workflow.

- Install: `npm run install:all`   Build the React client: `npm run build`
- Run: `npm start` (needs `MONGO_URL`, e.g. a throwaway local `mongod`; there is deliberately NO default database). `PORT` defaults to 3000.
- Health: `GET /api/health` (touches the database). API: `GET/POST /api/todos`, `PATCH /api/todos/:id` (`{done}`), `DELETE /api/todos/:id`.
- Unit tests: `npm test`. The page is built by Vite into `client/dist` and served by Express.
- Local mongod example: `mongod --dbpath /tmp/todo-db --port 27555 --bind_ip 127.0.0.1 &  MONGO_URL=mongodb://127.0.0.1:27555/todo npm start`

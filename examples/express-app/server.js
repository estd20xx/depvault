const express = require('express');
const app = express();
app.get('/', (_, res) => res.send('DepVault-served Express app'));
const server = app.listen(0, () => {
  const port = server.address().port;
  console.log('listening on', port);
  // Self-test: do an HTTP round-trip and exit cleanly.
  fetch(`http://127.0.0.1:${port}/`).then(r => r.text()).then(text => {
    console.log('response:', text);
    server.close(() => process.exit(0));
  }).catch(err => { console.error(err); process.exit(1); });
});

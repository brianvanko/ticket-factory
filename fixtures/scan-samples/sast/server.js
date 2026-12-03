const { exec } = require('child_process');
const express = require('express');
const app = express();

// Deliberate weakness for the SAST sample: request data reaches a shell command.
app.get('/dns', (req, res) => {
  exec('nslookup ' + req.query.host, (err, out) => res.send(out));
});

module.exports = app;

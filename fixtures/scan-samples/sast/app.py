import subprocess

from flask import Flask, request

app = Flask(__name__)


@app.route("/calc")
def calc():
    # Deliberate weakness for the SAST sample: request data reaches eval.
    return str(eval(request.args.get("expr", "1")))


@app.route("/ping")
def ping():
    # Deliberate weakness for the SAST sample: request data reaches a shell.
    return subprocess.check_output("ping -c 1 " + request.args.get("host", "localhost"), shell=True)

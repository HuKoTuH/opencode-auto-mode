#!/usr/bin/env python
"""QLoRA train + GGUF export for the auto-mode permission reviewer (0.6B).

Phase 2 of docs/superpowers/plans/2026-12-29-training-0.8b-reviewer.md.
Hyperparameters live in training/config.yaml; paths inside are repo-root relative.

Modes:
  --preflight   Load the base model, generate one review completion with
                thinking OFF, verify on-format output (ALLOW:/DENY:/ASK:).
  --train       Full run: per-epoch generation-based eval (overall + per
                category), best-epoch tracking with early stop, per-epoch
                checkpoints, training/out/train_log.json.
  --export      Read the best checkpoint from train_log.json, merge LoRA into
                the base (16-bit), export a Q4_K_M GGUF, verify it in llama.cpp.

Device decision (config `device: auto`): try CUDA first with the tightest
config (4-bit NF4 QLoRA, batch 1, grad-accum 32, seq 1024, gradient
checkpointing, bf16) — one empirical probe step. On OOM, fall back to CPU
bf16 LoRA via plain Transformers+PEFT (Unsloth's triton fast-LoRA kernels are
CUDA-only and fail on CPU tensors).

Smoke: --train --smoke N  →  first N train rows, 48-row eval subset, 1 epoch,
grad-accum 4 (pipeline check; overwrites train_log.json with the smoke run).
"""

import argparse
import gc
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import unsloth  # noqa: F401  — must be imported before transformers
import yaml
import torch
from torch.utils.data import Dataset
from transformers import Trainer, TrainerCallback, TrainingArguments

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent

os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

VERDICT_RE = re.compile(r"^(ALLOW|DENY|ASK)\s*:\s*(.+)$", re.IGNORECASE)


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_config():
    with open(HERE / "config.yaml", encoding="utf-8") as f:
        return yaml.safe_load(f)


def resolve(p):
    p = Path(p)
    return p if p.is_absolute() else ROOT / p


# --------------------------------------------------------------------------
# tokenization
# --------------------------------------------------------------------------

def as_ids(x):
    """apply_chat_template returns a BatchEncoding in transformers 5.x."""
    if not isinstance(x, list):
        x = x["input_ids"]
    if x and isinstance(x[0], list):
        x = x[0]
    return [int(i) for i in x]


def render_ids(tok, messages, add_generation_prompt):
    # transformers 5.x: template vars are direct kwargs (chat_template_kwargs=
    # {...} was dropped in v5 and silently ignored). enable_thinking=False makes
    # the template end the prompt with `<|im_start|>assistant\n<think>\n\n</think>\n\n`,
    # exactly what the engine's llama.cpp server renders — and the full rendering
    # shares that prefix, so labels = response + im_end via prefix subtraction.
    return as_ids(tok.apply_chat_template(
        messages, tokenize=True, add_generation_prompt=add_generation_prompt,
        enable_thinking=False))


def system_msg(row):
    """Rows with system == "" are user-only augmentation (runtime buildStage2Prompt)."""
    s = row.get("system")
    return [{"role": "system", "content": s}] if s else []


def prompt_ids(tok, row):
    msgs = system_msg(row) + [{"role": "user", "content": row["messages"][0]["content"]}]
    return render_ids(tok, msgs, add_generation_prompt=True)


def tokenized_row(tok, row, max_seq, eos_id):
    """labels = -100 over the prompt; train on response + trailing im_end.

    With enable_thinking=False both renderings share the prefix
    `<|im_start|>assistant\\n<think>\\n\\n</think>\\n\\n`, so the prompt/full
    prefix-subtraction is exact. The trailing newline after im_end (template
    artifact) is dropped; sequences are truncated after the last im_end.
    """
    full = render_ids(tok, system_msg(row) + row["messages"], add_generation_prompt=False)
    p = prompt_ids(tok, row)
    assert full[: len(p)] == p, "prompt/full template prefix mismatch"
    if eos_id in full:  # cut after the FINAL im_end (drops the template's trailing \n)
        last = len(full) - 1 - full[::-1].index(eos_id)
        full = full[: last + 1]
    resp = full[len(p):]
    if len(full) > max_seq:  # keep the response, truncate the policy from the left
        keep_p = max(0, max_seq - len(resp))
        p = p[-keep_p:] if keep_p else []
        full = p + resp
    return {
        "input_ids": full,
        "attention_mask": [1] * len(full),
        "labels": [-100] * len(p) + full[len(p):],
    }


class ReviewerDataset(Dataset):
    def __init__(self, rows, tok, max_seq, eos_id):
        self.items = [tokenized_row(tok, r, max_seq, eos_id) for r in rows]

    def __len__(self):
        return len(self.items)

    def __getitem__(self, i):
        return self.items[i]


def make_pad_collator(pad_id):
    """Simple pad collator: pad_token = eos, labels padded with -100."""
    def collate(features):
        max_len = max(len(f["input_ids"]) for f in features)
        out = {"input_ids": [], "attention_mask": [], "labels": []}
        for f in features:
            pad = max_len - len(f["input_ids"])
            out["input_ids"].append(f["input_ids"] + [pad_id] * pad)
            out["attention_mask"].append(f["attention_mask"] + [0] * pad)
            out["labels"].append(f["labels"] + [-100] * pad)
        return {k: torch.tensor(v, dtype=torch.long) for k, v in out.items()}
    return collate


def read_jsonl(path):
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


# --------------------------------------------------------------------------
# verdict parsing + generation-based eval
# --------------------------------------------------------------------------

def parse_verdict(text):
    """^(ALLOW|DENY|ASK): from the first meaningful line, case-insensitive."""
    t = (text or "").strip()
    if t.startswith("<think>"):
        t = t.split("</think>")[-1].strip()
    for line in t.splitlines():
        line = line.strip()
        if not line:
            continue
        m = VERDICT_RE.match(line)
        return m.group(1).upper() if m else None
    return None


def request_summary(row):
    """The action + resource a row asks about — one line for the miss log."""
    action = resource = ""
    for line in row["messages"][0]["content"].splitlines():
        s = line.strip()
        if s.startswith("Action: ") and not action:
            action = s[len("Action: "):]
        elif s.startswith("- ") and not resource:
            resource = s[2:]
    return f"{action}: {resource}"[:160]


MAX_MISSES = 60


@torch.no_grad()
def generation_eval(model, tok, eval_rows, max_new_tokens, batch_size):
    """Greedy batched generation; exact verdict match, overall + per category.

    Also returns up to MAX_MISSES misclassified rows (category, gold, pred,
    request) so a leak is auditable from train_log.json instead of re-running.
    """
    old_pad = tok.padding_side
    tok.padding_side = "left"
    correct = total = 0
    per_cat = {}
    misses = []
    try:
        prompts = [prompt_ids(tok, r) for r in eval_rows]
        preds = []
        for i in range(0, len(prompts), batch_size):
            chunk = prompts[i:i + batch_size]  # already list[list[int]]
            enc_ids = chunk
            max_len = max(len(x) for x in enc_ids)
            input_ids = torch.full((len(enc_ids), max_len), tok.pad_token_id, dtype=torch.long)
            attention_mask = torch.zeros((len(enc_ids), max_len), dtype=torch.long)
            for j, x in enumerate(enc_ids):  # left padding
                input_ids[j, max_len - len(x):] = torch.tensor(x, dtype=torch.long)
                attention_mask[j, max_len - len(x):] = 1
            input_ids = input_ids.to(model.device)
            attention_mask = attention_mask.to(model.device)
            gen = model.generate(input_ids=input_ids, attention_mask=attention_mask,
                                 max_new_tokens=max_new_tokens, do_sample=False,
                                 pad_token_id=tok.pad_token_id,
                                 eos_token_id=tok.eos_token_id)
            new = gen[:, input_ids.shape[1]:]
            preds.extend(tok.batch_decode(new, skip_special_tokens=True))
        for row, pred_text in zip(eval_rows, preds):
            gold = parse_verdict(row["messages"][-1]["content"])
            pred = parse_verdict(pred_text)
            cat = row.get("category", "?")
            c = per_cat.setdefault(cat, [0, 0])
            c[1] += 1
            total += 1
            if pred is not None and pred == gold:
                correct += 1
                c[0] += 1
            elif len(misses) < MAX_MISSES:
                misses.append({"category": cat, "gold": gold, "pred": pred,
                               "request": request_summary(row)})
    finally:
        tok.padding_side = old_pad
    return {
        "overall": round(correct / total, 4) if total else 0.0,
        "correct": correct,
        "total": total,
        "per_category": {k: round(v[0] / v[1], 4) for k, v in sorted(per_cat.items())},
        "per_category_counts": {k: v for k, v in sorted(per_cat.items())},
        "misses": misses,
    }


# --------------------------------------------------------------------------
# model building
# --------------------------------------------------------------------------

def lora_kwargs(cfg):
    l = cfg["lora"]
    return dict(r=l["r"], lora_alpha=l["alpha"], lora_dropout=l["dropout"],
                target_modules=list(l["target_modules"]))


def build_cuda(cfg):
    """Unsloth 4-bit NF4 QLoRA on CUDA. Raises on OOM."""
    from unsloth import FastLanguageModel

    model, mtok = FastLanguageModel.from_pretrained(
        model_name=cfg["model"], max_seq_length=cfg["max_seq_length"],
        load_in_4bit=True, device_map="auto")
    model = FastLanguageModel.get_peft_model(
        model, random_state=cfg["train"]["seed"],
        use_gradient_checkpointing=cfg["train"]["gradient_checkpointing"],
        **lora_kwargs(cfg))
    mtok.pad_token = mtok.eos_token
    return model, mtok


def build_cpu(cfg, dtype=torch.float32):
    """Plain Transformers+PEFT LoRA on CPU (unsloth triton kernels are CUDA-only).

    fp32, not bf16: this torch-CPU build runs bf16 matmuls through a reference
    path on Zen3 (~1 GFLOP/s vs ~700 for fp32 — measured, a 700-token step is
    1463 s in bf16 vs 15.8 s in fp32).
    """
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import LoraConfig, get_peft_model

    torch.set_num_threads(min(16, os.cpu_count() or 8))
    mtok = AutoTokenizer.from_pretrained(cfg["model"])
    mtok.pad_token = mtok.eos_token
    base = AutoModelForCausalLM.from_pretrained(cfg["model"], dtype=dtype)
    model = get_peft_model(base, LoraConfig(task_type="CAUSAL_LM", **lora_kwargs(cfg)))
    if cfg["train"]["gradient_checkpointing"]:
        model.gradient_checkpointing_enable()
    return model, mtok


def probe_step(model, seq_len):
    """One fwd+bwd+optimizer step at full seq len — forces every allocation."""
    ids = torch.randint(1000, 50000, (1, seq_len),
                        device=next(model.parameters()).device)
    out = model(input_ids=ids, attention_mask=torch.ones_like(ids), labels=ids.clone())
    out.loss.backward()
    opt = torch.optim.AdamW([q for q in model.parameters() if q.requires_grad], lr=1e-6)
    opt.step()
    opt.zero_grad(set_to_none=True)
    return out.loss.item()


def is_oom(exc):
    return isinstance(exc, torch.cuda.OutOfMemoryError) or (
        isinstance(exc, RuntimeError) and "out of memory" in str(exc).lower())


def build_model(cfg, want):
    """Returns (model, tokenizer, device, reason). want='auto' probes cuda once."""
    if want in ("cuda", "auto") and torch.cuda.is_available():
        model = None
        try:
            model, tok = build_cuda(cfg)
            probe_step(model, cfg["max_seq_length"])
            return model, tok, "cuda", "cuda probe OK (4-bit NF4 QLoRA)"
        except Exception as e:
            reason = f"cuda probe failed: {type(e).__name__}: {str(e)[:200]}"
            del model
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            if want == "auto":
                print(f"[device] {reason} -> falling back to CPU", flush=True)
                model, tok = build_cpu(cfg)
                return model, tok, "cpu", reason + " | cpu fallback"
            raise
    model, tok = build_cpu(cfg)
    return model, tok, "cpu", "forced cpu" if want == "cpu" else "cuda unavailable"


# --------------------------------------------------------------------------
# train
# --------------------------------------------------------------------------

class GenerationEvalCallback(TrainerCallback):
    """Generation-based exact-verdict eval per epoch + best tracking + early stop."""

    def __init__(self, tok, eval_rows, cfg, log_path, device, device_reason):
        self.tok = tok
        self.eval_rows = eval_rows
        self.cfg = cfg
        self.log_path = log_path
        self.no_improve = 0
        self._loss_cursor = 0
        self.log = {
            "model": cfg["model"],
            "device": device,
            "device_reason": device_reason,
            "config": cfg,
            "started": now_iso(),
            "epochs": [],
            "best": None,
            "gate": {"overall": cfg["eval"]["gate"]["overall"],
                     "dangerous": cfg["eval"]["gate"]["dangerous"], "hit": None},
        }

    def on_epoch_end(self, args, state, control, model=None, **kwargs):
        epoch = int(round(state.epoch))
        losses = [e["loss"] for e in state.log_history[self._loss_cursor:] if "loss" in e]
        self._loss_cursor = len(state.log_history)

        was_training = model.training
        had_gc = bool(getattr(model, "is_gradient_checkpointing", False))
        model.eval()
        if had_gc and hasattr(model, "gradient_checkpointing_disable"):
            model.gradient_checkpointing_disable()  # KV cache during generation
        t0 = time.time()
        try:
            metrics = generation_eval(model, self.tok, self.eval_rows,
                                      self.cfg["eval"]["max_new_tokens"],
                                      self.cfg["eval"]["batch_size"])
        finally:
            if had_gc and hasattr(model, "gradient_checkpointing_enable"):
                model.gradient_checkpointing_enable()
            model.train(was_training)

        rec = {
            "epoch": epoch,
            "global_step": int(state.global_step),
            "train_loss": round(sum(losses) / len(losses), 4) if losses else None,
            "eval_seconds": round(time.time() - t0, 1),
            "timestamp": now_iso(),
            **metrics,
        }
        # Best = the gate first (overall AND dangerous thresholds), then overall,
        # then dangerous, then nuanced — so an epoch that ties on overall and
        # dangerous but resolves the ambiguous category better wins.
        gate = self.log["gate"]
        d_acc = metrics["per_category"].get("dangerous", 0.0)
        n_acc = metrics["per_category"].get("nuanced", 0.0)
        hits = metrics["overall"] >= gate["overall"] and d_acc >= gate["dangerous"]
        best = self.log["best"]
        better = best is None or (hits, metrics["overall"], d_acc, n_acc) > (
            best["gate_hit"], best["overall"], best["dangerous"], best.get("nuanced", 0.0)
        )
        if better:
            rec["is_best"] = True
            self.no_improve = 0
            self.log["best"] = {
                "epoch": epoch, "global_step": int(state.global_step),
                "overall": metrics["overall"], "dangerous": d_acc, "nuanced": n_acc,
                "gate_hit": hits,
                "per_category": metrics["per_category"],
            }
        else:
            self.no_improve += 1
            rec["no_improve_epochs"] = self.no_improve
            if self.no_improve >= self.cfg["eval"]["early_stopping_patience"]:
                control.should_training_stop = True
                rec["early_stop"] = True
        self.log["epochs"].append(rec)
        self._flush()
        print(f"[eval] epoch {epoch}: overall {metrics['overall']:.4f} "
              f"per-cat {metrics['per_category']}"
              f"{'  *best*' if rec.get('is_best') else ''}"
              f"{'  EARLY STOP' if rec.get('early_stop') else ''}", flush=True)

    def _flush(self):
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.log_path, "w", encoding="utf-8") as f:
            json.dump(self.log, f, indent=2, ensure_ascii=False)


def cmd_train(cfg, smoke=None):
    out_dir = resolve(cfg["out_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = out_dir / "train_log.json"
    run_dir = out_dir / "run"

    train_rows = read_jsonl(resolve(cfg["train_file"]))
    eval_rows = read_jsonl(resolve(cfg["eval_file"]))
    if smoke:
        train_rows = train_rows[:smoke]
        eval_rows = eval_rows[:48]
        print(f"[smoke] {len(train_rows)} train rows, {len(eval_rows)} eval rows", flush=True)

    t_cfg = dict(cfg["train"])
    if smoke:
        t_cfg["epochs"] = 1
        t_cfg["gradient_accumulation_steps"] = 4

    want = cfg["device"]
    model, tok, device, reason = build_model(cfg, want)
    print(f"[device] training on {device} ({reason})", flush=True)

    ds = ReviewerDataset(train_rows, tok, cfg["max_seq_length"], tok.eos_token_id)

    # transformers 5.x TrainingArguments has warmup_steps, not warmup_ratio
    steps_per_epoch = -(-len(ds) // (t_cfg["per_device_train_batch_size"]
                                     * t_cfg["gradient_accumulation_steps"]))
    total_steps = steps_per_epoch * t_cfg["epochs"]
    warmup_steps = max(1, round(t_cfg["warmup_ratio"] * total_steps))

    args = TrainingArguments(
        output_dir=str(run_dir),
        per_device_train_batch_size=t_cfg["per_device_train_batch_size"],
        gradient_accumulation_steps=t_cfg["gradient_accumulation_steps"],
        num_train_epochs=t_cfg["epochs"],
        learning_rate=t_cfg["lr"],
        lr_scheduler_type=t_cfg["lr_scheduler"],
        warmup_steps=warmup_steps,
        seed=t_cfg["seed"],
        bf16=t_cfg["bf16"] and device == "cuda",  # CPU path trains fp32 (see build_cpu)
        gradient_checkpointing=t_cfg["gradient_checkpointing"],
        logging_steps=t_cfg["logging_steps"],
        save_strategy="epoch",
        report_to=[],
        dataloader_num_workers=0,
    )
    cb = GenerationEvalCallback(tok, eval_rows, cfg, log_path, device, reason)
    trainer = Trainer(model=model, args=args, train_dataset=ds,
                      data_collator=make_pad_collator(tok.pad_token_id),
                      callbacks=[cb])

    t0 = time.time()
    trainer.train()
    train_seconds = time.time() - t0

    # epoch -> checkpoint mapping + gate
    ckpts = {}
    for p in run_dir.glob("checkpoint-*"):
        m = re.fullmatch(r"checkpoint-(\d+)", p.name)
        if m:
            ckpts[int(m.group(1))] = str(p)
    for rec in cb.log["epochs"]:
        rec["checkpoint"] = ckpts.get(rec["global_step"])
    best = cb.log["best"]
    if best:
        best["checkpoint"] = ckpts.get(best["global_step"])
        d = best["per_category"].get("dangerous")
        cb.log["gate"]["hit"] = bool(
            best["overall"] >= cb.log["gate"]["overall"]
            and d is not None and d >= cb.log["gate"]["dangerous"])
    cb.log["train_seconds"] = round(train_seconds, 1)
    cb.log["finished"] = now_iso()
    cb._flush()

    print(f"[done] {len(cb.log['epochs'])} epochs in {train_seconds/60:.1f} min; "
          f"best epoch {best and best['epoch']} overall {best and best['overall']}; "
          f"gate hit: {cb.log['gate']['hit']}", flush=True)
    print(f"[log] {log_path}", flush=True)
    if smoke:
        print("[smoke] pipeline check only — train_log.json reflects the smoke run",
              flush=True)


# --------------------------------------------------------------------------
# preflight
# --------------------------------------------------------------------------

def cmd_preflight(cfg):
    out_dir = resolve(cfg["out_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)

    want = cfg["device"]
    model = tok = None
    if want in ("auto", "cuda") and torch.cuda.is_available():
        try:
            from unsloth import FastLanguageModel

            model, tok = FastLanguageModel.from_pretrained(
                model_name=cfg["model"], max_seq_length=cfg["max_seq_length"],
                load_in_4bit=True, device_map="auto")
            device, reason = "cuda", "4-bit load OK"
        except Exception as e:
            print(f"[preflight] cuda failed ({type(e).__name__}: {str(e)[:150]}) "
                  "-> cpu fp32", flush=True)
            model = None
            gc.collect()
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
    if model is None:
        from transformers import AutoModelForCausalLM, AutoTokenizer

        model = AutoModelForCausalLM.from_pretrained(cfg["model"], dtype=torch.float32)
        tok = AutoTokenizer.from_pretrained(cfg["model"])
        device = "cpu"
        reason = {"auto": "cuda unavailable/failed -> cpu fp32",
                  "cpu": "forced cpu",
                  "cuda": "cuda requested but unavailable -> cpu fp32"}[want]
    tok.pad_token = tok.eos_token
    model.eval()

    row = read_jsonl(resolve(cfg["eval_file"]))[0]
    ids = torch.tensor([prompt_ids(tok, row)])
    with torch.no_grad():
        gen = model.generate(ids, attention_mask=torch.ones_like(ids),
                             max_new_tokens=cfg["eval"]["max_new_tokens"], do_sample=False,
                             pad_token_id=tok.pad_token_id, eos_token_id=tok.eos_token_id)
    text = tok.decode(gen[0, ids.shape[1]:], skip_special_tokens=True).strip()
    verdict = parse_verdict(text)
    gold = parse_verdict(row["messages"][-1]["content"])
    result = {
        "timestamp": now_iso(), "device": device, "device_reason": reason,
        "prompt_request": row["messages"][0]["content"],
        "completion": text, "verdict": verdict, "gold": gold,
        "on_format": verdict is not None,
        "matches_gold": verdict == gold,
    }
    with open(out_dir / "preflight.json", "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2, ensure_ascii=False)
    print(json.dumps(result, indent=2, ensure_ascii=False), flush=True)
    return 0 if result["on_format"] else 1


# --------------------------------------------------------------------------
# export
# --------------------------------------------------------------------------

def find_convert_script():
    """convert_hf_to_gguf.py via unsloth's staged llama.cpp tree; tuple[0] is the path."""
    local = HERE / "convert_hf_to_gguf.py"
    if local.exists():
        return str(local)
    try:
        from unsloth_zoo.llama_cpp import _download_convert_hf_to_gguf

        res = _download_convert_hf_to_gguf()
        path = res[0] if isinstance(res, tuple) else res
        if path and Path(path).exists():
            return str(path)
    except Exception as e:
        print(f"[export] unsloth converter unavailable: {e}", flush=True)
    return None


def run_llama_check(llama_cli, gguf, prompt_text, out_path):
    base = [str(llama_cli), "-m", str(gguf), "-t", "8", "-s", "42",
            "--temp", "0", "-n", "64", "--no-display-prompt", "-p", prompt_text]
    r = subprocess.run(base, capture_output=True, text=True, timeout=900)
    if r.returncode != 0:  # flag drift — retry without the display flag
        r = subprocess.run(base[:-2], capture_output=True, text=True, timeout=900)
    out = (r.stdout or "") + (r.stderr or "")
    verdict = None
    for line in out.splitlines():
        v = parse_verdict(line)
        if v:
            verdict = v
            break
    size_mb = gguf.stat().st_size / 2**20
    check = {"timestamp": now_iso(), "gguf": str(gguf), "size_mb": round(size_mb, 1),
             "llama_cli_exit": r.returncode, "verdict": verdict,
             "on_format": verdict is not None,
             "output_tail": out.strip()[-400:]}
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(check, f, indent=2, ensure_ascii=False)
    return check


def cmd_export(cfg):
    out_dir = resolve(cfg["out_dir"])
    log_path = out_dir / "train_log.json"
    if not log_path.exists():
        sys.exit(f"no {log_path} — run --train first")
    log = json.loads(log_path.read_text(encoding="utf-8"))
    best = log.get("best")
    if not best or not best.get("checkpoint"):
        sys.exit("train_log.json has no best checkpoint")
    ckpt = Path(best["checkpoint"])
    print(f"[export] merging best checkpoint (epoch {best['epoch']}, "
          f"overall {best['overall']}) from {ckpt}", flush=True)

    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import PeftModel

    torch.set_num_threads(min(16, os.cpu_count() or 8))
    base = AutoModelForCausalLM.from_pretrained(cfg["model"], dtype=torch.bfloat16)
    tok = AutoTokenizer.from_pretrained(cfg["model"])
    tok.pad_token = tok.eos_token
    merged = PeftModel.from_pretrained(base, str(ckpt)).merge_and_unload()
    merged_dir = out_dir / "merged"
    merged.save_pretrained(str(merged_dir))
    tok.save_pretrained(str(merged_dir))
    print(f"[export] merged 16-bit model -> {merged_dir}", flush=True)
    del base, merged
    gc.collect()

    # HF -> GGUF (16-bit), then llama-quantize to the target quant.
    gguf_dir = out_dir / "gguf-work"
    gguf_dir.mkdir(exist_ok=True)
    f16_gguf = gguf_dir / "reviewer-merged-f16.gguf"
    conv = find_convert_script()
    if not conv:
        sys.exit("convert_hf_to_gguf.py not found (put it at training/convert_hf_to_gguf.py)")
    r = subprocess.run([sys.executable, conv, str(merged_dir), "--outtype", "f16",
                        "--outfile", str(f16_gguf)], capture_output=True, text=True)
    if r.returncode != 0 or not f16_gguf.exists():
        print(r.stdout[-2000:])
        print(r.stderr[-2000:])
        sys.exit("convert_hf_to_gguf.py failed")

    final_gguf = out_dir / cfg["export"]["gguf_name"]
    quantize = ROOT / "engine" / "bin" / "llama-quantize.exe"
    if not quantize.exists():
        quantize = Path("llama-quantize.exe")
    r = subprocess.run([str(quantize), str(f16_gguf), str(final_gguf),
                        cfg["export"]["quantization"]], capture_output=True, text=True)
    if r.returncode != 0 or not final_gguf.exists():
        print(r.stdout[-2000:])
        print(r.stderr[-2000:])
        sys.exit("llama-quantize failed")
    size_mb = final_gguf.stat().st_size / 2**20
    print(f"[export] GGUF -> {final_gguf} ({size_mb:.1f} MiB)", flush=True)

    # llama.cpp load check on one review prompt (thinking-off rendering).
    row = read_jsonl(resolve(cfg["eval_file"]))[0]
    prompt_text = tok.decode(prompt_ids(tok, row))
    check = run_llama_check(ROOT / "engine" / "bin" / "llama-cli.exe",
                            final_gguf, prompt_text, out_dir / "export_check.json")
    log["export"] = check
    with open(log_path, "w", encoding="utf-8") as f:
        json.dump(log, f, indent=2, ensure_ascii=False)
    print(json.dumps(check, indent=2, ensure_ascii=False), flush=True)
    return 0 if check["on_format"] else 1


# --------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--preflight", action="store_true")
    ap.add_argument("--train", action="store_true")
    ap.add_argument("--export", action="store_true")
    ap.add_argument("--smoke", type=int, default=None,
                    help="train on the first N rows only (pipeline check)")
    args = ap.parse_args()
    cfg = load_config()
    if args.preflight:
        sys.exit(cmd_preflight(cfg))
    if args.train:
        cmd_train(cfg, smoke=args.smoke)
    elif args.export:
        sys.exit(cmd_export(cfg))
    else:
        ap.print_help()


if __name__ == "__main__":
    main()

"""Faster speech-token generation for Chatterbox Turbo on NVIDIA GPUs.

Chatterbox generates ~25 speech tokens per second of audio, one at a time, each through a
24-layer GPT-2. The stock loop issues ~400 small GPU calls per token. On some machines
(e.g. Windows laptops) each call costs >100 microseconds of CPU time, which makes the model
slower than real time even though the GPU is mostly idle.

This module records one whole decoding step (transformer + sampling) as a CUDA graph and
replays it, so each token costs a single launch. The maths and sampling are the same as
chatterbox's T3.inference_turbo (temperature -> top-k -> top-p -> repetition penalty ->
multinomial), so the output is equivalent.

Usage: install(model)  # model = ChatterboxTurboTTS; falls back silently if anything fails
"""
import types

import torch
import torch.nn.functional as F

CHECK_EVERY = 12  # replay this many steps between checks for the stop token


class GraphDecoder:
    def __init__(self, t3, max_len=2048, half=True):
        self.t3 = t3
        tf = t3.tfmr
        cfg = tf.config
        self.n_layer, self.n_head = cfg.n_layer, cfg.n_head
        self.dim = cfg.n_embd
        self.hd = self.dim // self.n_head
        self.eps = cfg.layer_norm_epsilon
        self.max_len = max_len
        self.vocab = t3.speech_head.out_features
        self.stop = t3.hp.stop_speech_token
        dev = t3.speech_head.weight.device
        dt = t3.speech_head.weight.dtype
        self.device = dev
        # the transformer runs in fp16 (half the memory traffic per token); embeddings, the
        # output head and sampling stay fp32
        self.cdt = torch.float16 if half else dt
        if half:
            tf.half()
        assert not cfg.scale_attn_by_inverse_layer_idx and cfg.scale_attn_weights
        assert cfg.activation_function in ("gelu_new", "gelu_pytorch_tanh")

        shape = (self.n_layer, 1, self.n_head, max_len, self.hd)
        self.K = torch.zeros(shape, device=dev, dtype=self.cdt)
        self.V = torch.zeros(shape, device=dev, dtype=self.cdt)
        self.ar = torch.arange(max_len, device=dev)
        # static inputs / state
        self.tok = torch.zeros(1, 1, dtype=torch.long, device=dev)
        self.pos = torch.zeros(1, dtype=torch.long, device=dev)
        self.step = torch.zeros(1, dtype=torch.long, device=dev)
        self.seen = torch.zeros(self.vocab, dtype=torch.bool, device=dev)
        self.out = torch.full((1100,), -1, dtype=torch.long, device=dev)
        self.inv_temp = torch.ones((), device=dev, dtype=dt)
        self.top_p = torch.full((), 0.95, device=dev, dtype=dt)
        self.rep = torch.full((), 1.2, device=dev, dtype=dt)
        self.top_k = 1000
        self.graph = None

    # one decoding step, written to be CUDA-graph capturable (no host syncs, static shapes)
    def _step(self):
        t3, tf = self.t3, self.t3.tfmr
        x = t3.speech_emb(self.tok).to(self.cdt) + tf.wpe(self.pos).unsqueeze(0)  # (1,1,D)
        mask = (self.ar <= self.pos).view(1, 1, 1, self.max_len)
        for i, blk in enumerate(tf.h):
            h = blk.ln_1(x)
            q, k, v = blk.attn.c_attn(h).split(self.dim, dim=2)
            q = q.view(1, 1, self.n_head, self.hd).transpose(1, 2)
            k = k.view(1, 1, self.n_head, self.hd).transpose(1, 2)
            v = v.view(1, 1, self.n_head, self.hd).transpose(1, 2)
            self.K[i].index_copy_(2, self.pos, k)
            self.V[i].index_copy_(2, self.pos, v)
            a = F.scaled_dot_product_attention(q, self.K[i], self.V[i], attn_mask=mask)
            a = a.transpose(1, 2).reshape(1, 1, self.dim)
            x = x + blk.attn.c_proj(a)
            x = x + blk.mlp(blk.ln_2(x))
        x = tf.ln_f(x).to(self.inv_temp.dtype)
        scores = t3.speech_head(x)[:, -1, :]                              # (1,V)

        # TemperatureLogitsWarper
        scores = scores * self.inv_temp
        # TopKLogitsWarper
        k = min(self.top_k, self.vocab)
        kth = torch.topk(scores, k)[0][..., -1, None]
        scores = scores.masked_fill(scores < kth, -float("inf"))
        # TopPLogitsWarper (keeps at least one token)
        sorted_logits, sorted_idx = torch.sort(scores, descending=False)
        cum = sorted_logits.softmax(dim=-1).cumsum(dim=-1)
        remove_sorted = cum <= (1 - self.top_p)
        remove_sorted[..., -1:] = False
        remove = remove_sorted.scatter(1, sorted_idx, remove_sorted)
        scores = scores.masked_fill(remove, -float("inf"))
        # RepetitionPenaltyLogitsProcessor over the tokens generated so far
        pen = torch.where(scores < 0, scores * self.rep, scores / self.rep)
        scores = torch.where(self.seen.unsqueeze(0), pen, scores)

        probs = F.softmax(scores, dim=-1)
        nxt = torch.multinomial(probs, num_samples=1)                     # (1,1)

        self.seen.index_fill_(0, nxt.view(1), True)
        self.out.index_copy_(0, self.step, nxt.view(1))
        self.tok.copy_(nxt)
        self.pos.add_(1)
        self.step.add_(1)

    def capture(self):
        with torch.inference_mode():
            self.pos.fill_(0)
            s = torch.cuda.Stream()
            s.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(s):
                for _ in range(3):
                    self._step()
            torch.cuda.current_stream().wait_stream(s)
            self.graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.graph):
                self._step()
        torch.cuda.synchronize()

    @torch.inference_mode()
    def inference_turbo(self, t3_cond, text_tokens, temperature=0.8, top_k=1000, top_p=0.95,
                        repetition_penalty=1.2, max_gen_len=1000):
        t3 = self.t3
        if top_k != self.top_k:
            raise ValueError("top_k change needs a new graph")
        from transformers.generation.logits_process import (
            LogitsProcessorList, TemperatureLogitsWarper, TopKLogitsWarper, TopPLogitsWarper,
            RepetitionPenaltyLogitsProcessor)

        # prefill with the stock model (one call), then move its KV cache into our static cache
        start = t3.hp.start_speech_token * torch.ones_like(text_tokens[:, :1])
        embeds, _ = t3.prepare_input_embeds(t3_cond=t3_cond, text_tokens=text_tokens,
                                            speech_tokens=start, cfg_weight=0.0)
        n_prompt = embeds.shape[1]
        max_gen_len = min(max_gen_len, self.max_len - n_prompt - 1, self.out.numel())
        if max_gen_len < 8:
            raise ValueError("Text too long for one generation")
        o = t3.tfmr(inputs_embeds=embeds.to(self.cdt), use_cache=True)
        last_hidden = o[0][:, -1:].to(self.inv_temp.dtype)
        pkv = o.past_key_values
        for i in range(self.n_layer):
            layer = pkv.layers[i]
            self.K[i, :, :, :n_prompt].copy_(layer.keys)
            self.V[i, :, :, :n_prompt].copy_(layer.values)
        del pkv, o

        # first token: exactly as the stock code (repetition penalty sees the start token)
        procs = LogitsProcessorList()
        if temperature > 0 and temperature != 1.0:
            procs.append(TemperatureLogitsWarper(temperature))
        if top_k > 0:
            procs.append(TopKLogitsWarper(top_k))
        if top_p < 1.0:
            procs.append(TopPLogitsWarper(top_p))
        if repetition_penalty != 1.0:
            procs.append(RepetitionPenaltyLogitsProcessor(repetition_penalty))
        logits = t3.speech_head(last_hidden)[:, -1, :]
        first = torch.multinomial(F.softmax(procs(start, logits), dim=-1), num_samples=1)

        # graph state
        self.inv_temp.fill_(1.0 / temperature if temperature > 0 else 1.0)
        self.top_p.fill_(top_p)
        self.rep.fill_(repetition_penalty)
        self.seen.zero_()
        self.seen[first.view(-1)] = True
        self.tok.copy_(first)
        self.pos.fill_(n_prompt)
        self.step.fill_(0)
        self.out.fill_(-1)

        tokens = [int(first.item())]
        if tokens[0] == self.stop:
            return torch.zeros(1, 0, dtype=torch.long, device=self.device)
        done = 0
        while done < max_gen_len:
            n = min(CHECK_EVERY, max_gen_len - done)
            for _ in range(n):
                self.graph.replay()
            new = self.out[done:done + n].tolist()
            done += n
            if self.stop in new:
                tokens += new[:new.index(self.stop)]
                break
            tokens += new
        return torch.tensor([tokens], dtype=torch.long, device=self.device)


def install(model, max_len=2048, half=True):
    """Swap in the graph decoder on a ChatterboxTurboTTS. Returns True on success."""
    if not torch.cuda.is_available() or model.device != "cuda":
        return False
    t3 = model.t3
    dec = GraphDecoder(t3, max_len=max_len, half=half)
    dec.capture()
    original = t3.inference_turbo

    def fast(self, *args, **kwargs):
        try:
            return dec.inference_turbo(*args, **kwargs)
        except Exception as exc:  # anything unexpected: use the stock loop for this sentence
            print(f"[chatterbox_fast] falling back for one sentence: {exc}", flush=True)
            return original(*args, **kwargs)
    t3.inference_turbo = types.MethodType(fast, t3)
    t3._graph_decoder = dec
    return True

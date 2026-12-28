"""Local summary estimates. No provider client, stored draft or queued work on preview."""

import hashlib
import json
import re
import uuid
from decimal import Decimal
from math import ceil
from statistics import median

from django.conf import settings
from django.core import signing
from django.db.models import F
from rest_framework.exceptions import APIException, ValidationError

from knowledge.models import ProcessingJob, SummaryCost
from knowledge.organizations import active_scope
from knowledge.services import ai
from knowledge.services.processing import passages_for_document
from knowledge.services.schemas import SummaryExtraction

SALT = "knowledge.import-estimate.v1"
QUOTE_SECONDS = 15 * 60
SCHEMA = json.dumps(SummaryExtraction.model_json_schema(), separators=(",", ":"))


class StaleEstimate(APIException):
    status_code = 409
    default_detail = "The estimate expired or the import changed. Review a fresh estimate before approving."


def fingerprint(name, digest):
    return hashlib.sha256(f"{name}\0{digest}".encode()).hexdigest()


def policy():
    return {
        "model": settings.ANTHROPIC_MODEL,
        "input_rate": str(settings.SONNET_INPUT_USD_PER_MILLION),
        "output_rate": str(settings.SONNET_OUTPUT_USD_PER_MILLION),
        "attempts": settings.JOB_MAX_ATTEMPTS,
        "max_output": ai.SUMMARY_MAX_OUTPUT,
        "prompt_version": fingerprint(ai.SUMMARY_INSTRUCTIONS + ai.MERGE_INSTRUCTIONS, SCHEMA),
        "chunk_chars": settings.CHUNK_MAX_CHARS,
        "group_chars": settings.SUMMARY_GROUP_CHARS,
    }


def price(incoming, outgoing, rates):
    return (Decimal(rates["input_rate"]) * incoming + Decimal(rates["output_rate"]) * outgoing) / 1_000_000


def tokens(text):
    # Approximate English prose at 3 chars/token. Code, IDs and non-ASCII
    # scripts usually need more tokens. The provider's tokenizer is not local.
    extra_bytes = len(text.encode("utf-8")) - len(text)
    symbols = len(re.findall(r'[0-9{}\[\]<>_\\|=/#`]', text))
    return ceil(len(text) / 3 + extra_bytes / 2 + symbols / 5)


def calibration(project):
    """Use recent clean single-attempt jobs from this project. Shrink sparse data toward 1."""
    ratios = {False: [], True: []}
    if project:
        recent = SummaryCost.objects.filter(
            job__document__project=project, job__status=ProcessingJob.Status.SUCCEEDED,
            job__attempts=1, model=settings.ANTHROPIC_MODEL, recorded_output__gt=0,
        ).order_by("-approved_at")[:60]
        for row in recent:
            plan = row.estimate
            if row.recorded_calls == plan["calls"] and plan["policy"]["prompt_version"] == policy()["prompt_version"]:
                ratios[plan["calls"] > 1].append((
                    row.recorded_input / plan["raw_input"], row.recorded_output / plan["raw_output"],
                ))

    def scale(samples):
        return tuple(
            min(1.8, max(0.6, 1 + (median(axis) - 1) * len(samples) / (len(samples) + 8)))
            for axis in zip(*samples)
        ) if samples else (1, 1)

    return {key: scale(values) for key, values in ratios.items()}


def estimate_document(name, text, factors, rates):
    # Stand-in for the not-yet-allocated document ID used in passage labels.
    passages = passages_for_document(
        document_id=9999, project_id=0, filename=name, uploaded_at=None, markdown=text,
    )
    groups = ai._groups(passages, settings.SUMMARY_GROUP_CHARS)
    overhead = tokens(ai.SUMMARY_INSTRUCTIONS + SCHEMA + "Passages:\n") + 30
    inputs, outputs = [], []
    for group in groups:
        inputs.append(overhead + tokens(ai._render_passages(group)))
        body = "\n".join(p.text for p in group)
        turns = len(re.findall(r"^## (?:User|Assistant|System)$", body, re.M))
        # Budget for the JSON envelope plus evidence items and citation IDs.
        outputs.append(min(ai.SUMMARY_MAX_OUTPUT, 220 + tokens(body) // 3 + 9 * turns))
    merge = len(groups) > 1
    partial_tokens = sum(outputs) if merge else 0
    if merge:
        inputs.append(overhead + tokens(ai.MERGE_INSTRUCTIONS + ai.merge_catalog(passages)) + partial_tokens)
        outputs.append(min(ai.SUMMARY_MAX_OUTPUT, 220 + partial_tokens // 2))
    in_scale, out_scale = factors[merge]
    incoming = ceil((sum(inputs) - partial_tokens) * in_scale + partial_tokens * out_scale)
    outgoing = sum(min(ai.SUMMARY_MAX_OUTPUT, ceil(o * out_scale)) for o in outputs)
    base = price(incoming, outgoing, rates)
    low = price(int(incoming * .7), int(outgoing * .45), rates)
    high_output = sum(min(ai.SUMMARY_MAX_OUTPUT, ceil(o * out_scale * 2.2)) for o in outputs)
    high = price(ceil(incoming * 1.5), high_output, rates)
    return {
        "raw_input": sum(inputs), "raw_output": sum(outputs),
        "input_tokens": incoming, "output_tokens": outgoing,
        "calls": len(inputs), "chunks": len(passages), "groups": len(groups),
        "usd": str(base), "low": str(low), "high": str(high),
        "retry_usd": str(high * rates["attempts"]),
    }


def context(user, project, documents, retry):
    return {
        "user": user.pk, "scope": active_scope(), "project": project.pk if project else None,
        "retry": retry.pk if retry else None, "policy": policy(),
        "manifest": [fingerprint(name, digest) for name, _, digest in documents],
    }


def preview(user, project, documents, retry=None):
    ctx = context(user, project, documents, retry)
    rates = ctx["policy"]
    if not rates["model"].startswith("claude-sonnet-5") and not settings.CUSTOM_MODEL_PRICES:
        raise ValidationError({"model": ["Configure the current model's token prices before importing."]})
    existing = set()
    if project and not retry:
        existing = set(project.documents.filter(content_hash__in=[d[2] for d in documents])
                       .values_list("content_hash", flat=True))
    factors = calibration(project)
    seen = set()
    items = []
    for name, text, digest in documents:
        duplicate = "project" if digest in existing else "batch" if digest in seen else None
        seen.add(digest)
        if duplicate:
            items.append({"duplicate": duplicate, "calls": 0, "input_tokens": 0, "output_tokens": 0,
                          "usd": "0", "low": "0", "high": "0", "retry_usd": "0"})
        else:
            items.append({"duplicate": None, **estimate_document(name, text, factors, rates)})
    totals = {k: str(sum(Decimal(row[k]) for row in items)) for k in ("usd", "low", "high", "retry_usd")}
    totals.update({k: sum(row[k] for row in items) for k in ("calls", "input_tokens", "output_tokens")})
    payload = {"context": ctx, "items": items, "id": str(uuid.uuid4())}
    return {"items": items, "total": totals, "model": rates["model"], "max_attempts": rates["attempts"],
            "quote": signing.dumps(payload, salt=SALT, compress=True)}


def approved_plan(data, user, project, documents, retry=None):
    if data.get("approve") not in (True, "true") or not isinstance(data.get("quote"), str):
        raise ValidationError({"quote": ["Preview and approve the estimated cost first."]})
    try:
        payload = signing.loads(data["quote"], salt=SALT, max_age=QUOTE_SECONDS)
    except (signing.BadSignature, ValueError, UnicodeError) as exc:
        raise StaleEstimate() from exc
    if payload["context"] != context(user, project, documents, retry):
        raise StaleEstimate()
    return payload


def save_approval(job, user, plan, index):
    item = plan["items"][index]
    if item["duplicate"]:
        # A previously existing file may have been deleted since preview.
        raise StaleEstimate()
    rates = plan["context"]["policy"]
    key = uuid.uuid5(uuid.UUID(plan["id"]), str(index))
    _, created = SummaryCost.objects.get_or_create(
        pk=key,
        defaults={
            "job": job, "approved_by": user, "model": rates["model"],
            "estimate": {**item, "policy": rates, "fingerprint": plan["context"]["manifest"][index]},
        },
    )
    if not created:
        raise StaleEstimate()


def record_response(cost, incoming, outgoing):
    SummaryCost.objects.filter(pk=cost.pk).update(
        recorded_calls=F("recorded_calls") + 1,
        recorded_input=F("recorded_input") + incoming,
        recorded_output=F("recorded_output") + outgoing,
        recorded_usd=F("recorded_usd") + price(incoming, outgoing, cost.estimate["policy"]),
    )


def cost_comparison(document):
    costs = SummaryCost.objects.filter(job__document=document).order_by("approved_at")
    rows = list(costs)
    if not rows:
        return None
    recorded = sum(row.recorded_usd for row in rows)
    quoted = sum(Decimal(row.estimate["usd"]) for row in rows)
    calls = sum(row.recorded_calls for row in rows)
    return {"estimated_usd": str(quoted), "recorded_usd": str(recorded) if calls else None,
            "difference_usd": str(recorded - quoted) if calls else None, "recorded_calls": calls}

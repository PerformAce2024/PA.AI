from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings
from rest_framework.test import APIClient

from knowledge.models import Document, ProcessingJob, Project, ProjectMembership, SummaryCost, UsageEvent
from knowledge.services.estimates import calibration
from knowledge.services.processing import process_available
from knowledge.services.schemas import SummaryExtraction


@override_settings(SONNET_INPUT_USD_PER_MILLION=2.0, SONNET_OUTPUT_USD_PER_MILLION=10.0,
                   ANTHROPIC_MODEL="claude-sonnet-5", JOB_MAX_ATTEMPTS=3)
class EstimateTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user("owner")
        self.project = Project.objects.create(owner=self.user, name="Notes")
        self.client = APIClient()
        self.client.force_authenticate(self.user)
        self.url = f"/api/projects/{self.project.pk}/documents/"

    def post(self, url, texts, **fields):
        files = [SimpleUploadedFile(f"draft-{i}.md", t.encode()) for i, t in enumerate(texts)]
        return self.client.post(url, {**fields, "files": files}, format="multipart")

    def estimate(self, *texts):
        response = self.post("/api/imports/estimate/", texts, project_id=self.project.pk)
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def approve(self, estimate, *texts):
        return self.post(self.url, texts, quote=estimate["quote"], approve="true")

    @patch("knowledge.services.ai.build_client")
    def test_local_preview_only_and_planned_calls(self, client):
        short = ("x" * 99 + "\n") * 240
        long = ("x" * 99 + "\n") * 250
        preview = self.estimate(short, long, short)
        a, b, dup = preview["items"]
        self.assertEqual([a["calls"], b["calls"], dup["calls"]], [1, 3, 0])
        self.assertEqual(dup["duplicate"], "batch")
        self.assertEqual(dup["usd"], "0")
        self.assertGreater(b["input_tokens"], 2 * a["input_tokens"])
        total = preview["total"]
        self.assertEqual(total["calls"], 4)
        self.assertEqual(Decimal(total["usd"]), Decimal(a["usd"]) + Decimal(b["usd"]))
        self.assertLess(Decimal(total["low"]), Decimal(total["usd"]))
        self.assertGreater(Decimal(total["high"]), Decimal(total["usd"]))
        self.assertEqual(Decimal(total["retry_usd"]), Decimal(total["high"]) * 3)
        self.assertFalse(any(m.objects.exists() for m in (Document, ProcessingJob, SummaryCost, UsageEvent)))
        client.assert_not_called()

    def test_approval_binds_content_actor_target_policy_and_expiration(self):
        estimate = self.estimate("hello")
        self.assertEqual(self.post(self.url, ["hello"], quote=estimate["quote"]).status_code, 400)
        self.assertEqual(self.post(self.url, ["hello"], approve="true").status_code, 400)
        self.assertEqual(self.approve(estimate, "edited").status_code, 409)
        self.assertEqual(self.approve({"quote": "made-up"}, "hello").status_code, 409)
        with self.settings(SONNET_INPUT_USD_PER_MILLION=3.0):
            self.assertEqual(self.approve(estimate, "hello").status_code, 409)
        with patch("knowledge.services.estimates.QUOTE_SECONDS", -1):
            self.assertEqual(self.approve(estimate, "hello").status_code, 409)
        another = Project.objects.create(owner=self.user, name="Other")
        self.assertEqual(self.post(f"/api/projects/{another.pk}/documents/", ["hello"],
                                   approve="true", quote=estimate["quote"]).status_code, 409)
        member = get_user_model().objects.create_user("member")
        self.client.force_authenticate(member)
        self.assertEqual(self.post("/api/imports/estimate/", ["hello"], project_id=self.project.pk).status_code, 404)
        ProjectMembership.objects.create(project=self.project, user=member)
        self.assertEqual(self.approve(estimate, "hello").status_code, 409)
        self.assertFalse(ProcessingJob.objects.exists())

    def test_existing_and_batch_duplicates_and_deleted_matching_source(self):
        data = self.estimate("same", "same")
        self.assertEqual(self.approve(data, "same", "same").status_code, 201)
        self.assertEqual(self.approve(data, "same", "same").status_code, 200)
        self.assertEqual(SummaryCost.objects.count(), 1)
        mixed = self.estimate("new", "same")
        self.assertEqual(mixed["items"][1]["duplicate"], "project")
        Document.objects.all().delete()
        self.assertEqual(self.approve(mixed, "new", "same").status_code, 409)
        self.assertFalse(Document.objects.exists())
        self.assertEqual(self.approve(data, "same", "same").status_code, 409)

    def test_new_project_creation_is_atomic_and_replay_safe(self):
        estimate = self.post("/api/imports/estimate/", ["meeting"]).json()
        for expected in (201, 409):
            submitted = self.post("/api/imports/new-project/", ["meeting"], name="New",
                                  quote=estimate["quote"], approve="true")
            self.assertEqual(submitted.status_code, expected)
        self.assertEqual(Project.objects.filter(name="New").count(), 1)
        self.assertEqual(SummaryCost.objects.count(), 1)

    @patch("knowledge.services.ai.build_client")
    def test_worker_does_not_charge_changed_or_unapproved_jobs(self, client):
        self.approve(self.estimate("hello"), "hello")
        Document.objects.update(markdown_text="changed")
        process_available()
        self.assertEqual(ProcessingJob.objects.get().status, "failed")
        client.assert_not_called()

    @patch("knowledge.services.ai.build_client")
    def test_job_without_approval_fails_closed(self, client):
        doc = Document.objects.create(project=self.project, uploader=self.user, filename="doc.md",
                                      markdown_text="No approval", content_hash="missing")
        job = ProcessingJob.objects.create(document=doc)
        process_available()
        job.refresh_from_db()
        self.assertEqual(job.status, "failed")
        client.assert_not_called()

    @patch("knowledge.services.ai.build_client")
    def test_measured_cost_comparison_and_learning(self, client):
        quote = self.estimate("hello")
        self.approve(quote, "hello")
        client.return_value.model_name = "claude-sonnet-5"
        client.return_value.messages.parse.return_value = response()
        process_available()
        receipt = SummaryCost.objects.get()
        self.assertEqual(receipt.recorded_calls, 1)
        self.assertEqual(receipt.recorded_usd, Decimal("0.014"))
        self.assertEqual(receipt.job.status, "succeeded")
        self.assertGreater(calibration(self.project)[False][1], 1)
        self.assertGreater(self.estimate("other")["total"]["output_tokens"], quote["total"]["output_tokens"])
        doc = self.client.get(f"/api/documents/{receipt.job.document_id}/").json()
        self.assertEqual(Decimal(doc["summary_cost"]["difference_usd"]),
                         Decimal("0.014") - Decimal(quote["total"]["usd"]))
        self.assertEqual(self.client.post(f"/api/documents/{doc['id']}/retry/estimate/").status_code, 400)

    @patch("knowledge.services.ai.build_client")
    def test_partial_usage_survives_failure_and_retry_requires_approval(self, client):
        text = ("x" * 99 + "\n") * 250
        self.approve(self.estimate(text), text)
        client.return_value.messages.parse.side_effect = [response(), response(), response(False)] * 3
        process_available()
        receipt = SummaryCost.objects.get()
        self.assertEqual(receipt.recorded_calls, 9)
        self.assertEqual(receipt.recorded_usd, Decimal("0.126"))
        self.assertEqual(sum(UsageEvent.objects.filter(action="summarize")
                             .values_list("estimated_cost_usd", flat=True)), receipt.recorded_usd)
        url = f"/api/documents/{receipt.job.document_id}/retry/"
        self.assertEqual(self.client.post(url).status_code, 400)
        member = get_user_model().objects.create_user("member")
        ProjectMembership.objects.create(project=self.project, user=member)
        self.client.force_authenticate(member)
        self.assertEqual(self.client.post(url + "estimate/").status_code, 403)
        self.client.force_authenticate(self.user)
        estimate = self.client.post(url + "estimate/").json()
        self.assertEqual(estimate["total"]["calls"], 3)
        self.assertEqual(self.client.post(url, {"approve": "true", "quote": estimate["quote"]}).status_code, 200)
        self.assertEqual(SummaryCost.objects.count(), 2)


def response(valid=True):
    return SimpleNamespace(
        usage=SimpleNamespace(input_tokens=2000, output_tokens=1000),
        parsed_output=SummaryExtraction(
            overview="", overview_passage_ids=[], key_learnings=[], decisions=[], completed_work=[],
            open_tasks=[], blockers=[], next_steps=[],
        ) if valid else None,
    )

"""Register production API routers in application order."""


def register_domain_routes(app):
    from .review_monitor import router as review_monitor_router
    app.include_router(review_monitor_router)
    from . import conversion_workbooks  # register workbook routes on the conversion router
    from .review import router as review_router
    app.include_router(review_router)
    from .review_chat import router as review_chat_router
    app.include_router(review_chat_router)
    from .reviews.api import router as review_records_router
    app.include_router(review_records_router)
    from .operations import router as operations_router
    app.include_router(operations_router)
    from .corrections import router as corrections_router
    app.include_router(corrections_router)
    from .accounts import router as accounts_router
    app.include_router(accounts_router)
    from .passkeys import router as passkeys_router
    app.include_router(passkeys_router)
    from .anomalies import router as anomalies_router
    app.include_router(anomalies_router)
    from .analysis import router as analysis_router
    app.include_router(analysis_router)
    from .student_sheets import router as student_sheets_router
    app.include_router(student_sheets_router)
    from .result_reports import router as result_reports_router
    app.include_router(result_reports_router)
    from .paper_lesson import router as paper_lesson_router
    app.include_router(paper_lesson_router)
    from .roster import router as roster_router
    app.include_router(roster_router)
    from .release import router as release_router
    app.include_router(release_router)
    from .storage_jobs import router as storage_jobs_router
    app.include_router(storage_jobs_router)
    from .storage_connections import router as storage_connections_router
    app.include_router(storage_connections_router)
    from .system_storage import router as system_storage_router
    app.include_router(system_storage_router)
    from .alignment import router as alignment_router
    app.include_router(alignment_router)
    from .scanner_auth import router as scanner_auth_router
    app.include_router(scanner_auth_router)
    from .compatible_ai_sessions import router as compatible_ai_sessions_router
    app.include_router(compatible_ai_sessions_router)
    from .statistics_projects import router as statistics_projects_router
    app.include_router(statistics_projects_router)
    from .realtime import router as realtime_router
    app.include_router(realtime_router)
    from .observability.audit import router as audit_router
    app.include_router(audit_router)
    from .observability.log_api import router as log_settings_router
    app.include_router(log_settings_router)
    from .conversion_routes import router as conversion_router
    app.include_router(conversion_router)
    from .deletion import router as deletion_router
    app.include_router(deletion_router)
    from .scanner_pipeline import router as scanner_pipeline_router
    app.include_router(scanner_pipeline_router)
    from .scanner_reviews import router as scanner_reviews_router
    app.include_router(scanner_reviews_router)
    from .room_tags import router as room_tags_router
    app.include_router(room_tags_router)
    from .scanner_workbench import router as scanner_workbench_router
    app.include_router(scanner_workbench_router)
    from .paper_workbench import router as paper_workbench_router
    app.include_router(paper_workbench_router)
    from .scanner_diagnostics import router as scanner_diagnostics_router
    app.include_router(scanner_diagnostics_router)

    from .school import router as school_router
    app.include_router(school_router)
    from .tags import router as tags_router
    app.include_router(tags_router)
    from .student_import import router as student_import_router
    app.include_router(student_import_router)

    from .scoring_changes import router as scoring_changes_router
    app.include_router(scoring_changes_router)

    from .workflow import router as workflow_router
    app.include_router(workflow_router)

    from .teaching import router as teaching_router
    app.include_router(teaching_router)
    from .electives import router as electives_router
    app.include_router(electives_router)

    from .record_deletion import router as record_deletion_router
    app.include_router(record_deletion_router)

    from .login_footer import router as login_footer_router
    app.include_router(login_footer_router)
    from .site_title import router as site_title_router
    app.include_router(site_title_router)
    from .maintenance import router as maintenance_router
    app.include_router(maintenance_router)
    from .feedback import router as feedback_router
    app.include_router(feedback_router)
    from .exam_catalog import router as exam_catalog_router
    app.include_router(exam_catalog_router)
    from .exam_status import router as exam_status_router
    app.include_router(exam_status_router)
    from .selection_import import router as selection_import_router
    app.include_router(selection_import_router)
    from .observability.access_api import router as http_access_router
    app.include_router(http_access_router)
    from .observability.analytics import router as http_analytics_router
    app.include_router(http_analytics_router)
    from .observability.activity import router as account_activity_router
    app.include_router(account_activity_router)

    from .gradebook import router as gradebook_router
    app.include_router(gradebook_router)
    from .objective_review import router as objective_review_router
    app.include_router(objective_review_router)
    from .conversion_bindings import router as conversion_bindings_router
    app.include_router(conversion_bindings_router)

    from .file_management import router as file_management_router
    app.include_router(file_management_router)

    from .workspace_activity import router as workspace_activity_router
    app.include_router(workspace_activity_router)

    from .comparison import router as comparison_router
    app.include_router(comparison_router)

    from .ai_admin import router as ai_admin_router
    app.include_router(ai_admin_router)

    from .home_ai import router as home_ai_router
    app.include_router(home_ai_router)
    from .home_ai_oauth import router as home_ai_oauth_router
    app.include_router(home_ai_oauth_router)
    from .site_domain_settings import router as site_domain_settings_router
    app.include_router(site_domain_settings_router)
    from .site_messages import router as site_messages_router
    app.include_router(site_messages_router)
    from .template_version_settings import router as template_version_settings_router
    app.include_router(template_version_settings_router)
    from .system_load import router as system_load_router
    app.include_router(system_load_router)

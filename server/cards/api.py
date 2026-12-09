from fastapi import APIRouter, Depends

from .. import compatible_templates, teacher_templates, templates
from ..compatible_ai_sessions import workbench_router
from ..dependencies import user
from . import publishing


CARD_PREFIX = '/api/card/v1'
shared_template_routes = APIRouter()


def register_card_api(app):
    workbench = APIRouter(prefix=CARD_PREFIX, tags=['card-workbench'], dependencies=[Depends(user)])
    workbench.include_router(shared_template_routes)
    for router in (publishing.router, templates.router, compatible_templates.router, teacher_templates.router, workbench_router):
        workbench.include_router(router)
        # Older clients and integrations keep their original versioned routes.
        app.include_router(router, prefix='/api/v1')
    app.include_router(workbench)

"""Validation errors with text intended for the template editor."""


class TemplateValidationError(ValueError):
    def __init__(self, public_message: str):
        super().__init__(public_message)
        self.public_message = public_message

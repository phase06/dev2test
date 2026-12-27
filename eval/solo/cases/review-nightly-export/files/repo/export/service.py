"""Connection to the order service. The real one lives in the company network."""


class ServiceError(Exception):
    """The service could not answer. Trying again usually helps."""


def connect():
    raise SystemExit("Only available on the export server.")

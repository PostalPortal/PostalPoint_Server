# PostalPoint Server

This is a simple, lightweight database API server for PostalPoint Retail, using the same protocol
as the embedded server built-in to PostalPoint.

When normally using PostalPoint in a multi-system environment, one computer must be designated as
the "Host PC" and all other systems connect to its embedded web/API server. This has the drawback
of needing the Host PC to always be on and running PostalPoint.

This server fills the role of the Host PC in a headless server environment.
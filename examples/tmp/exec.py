from daytona_sdk import CreateSandboxParams, Daytona, Image

daytona = Daytona()

image = Image.base("python:3.13.2-slim-bookworm") \
    .run_commands("pip install uuid")

sandbox = daytona.create_image("test-image:0.0.11", image, verbose=True)

print(sandbox.id)

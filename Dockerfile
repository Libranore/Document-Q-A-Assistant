FROM eclipse-temurin:17-jre-jammy AS jre
FROM python:3.12-slim-bookworm
COPY --from=jre /opt/java/openjdk /opt/java/openjdk
WORKDIR /app
COPY agent/requirements.txt agent/requirements.txt
RUN pip install --no-cache-dir -r agent/requirements.txt
COPY agent/*.py agent/
COPY target/manual-workspace-0.1.0.jar app.jar
USER 10001:10001
ENTRYPOINT ["/opt/java/openjdk/bin/java","-jar","/app/app.jar"]

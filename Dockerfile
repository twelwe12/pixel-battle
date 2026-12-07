# Built without Gradle: the project has no dependencies, so javac and jar are enough.
FROM eclipse-temurin:21-jdk AS build
WORKDIR /app
COPY src ./src
RUN mkdir out \
 && javac --release 21 -encoding UTF-8 -d out $(find src/main/java -name '*.java') \
 && cp -r src/main/resources/. out/ \
 && jar --create --file pixel-battle.jar --main-class ua.pixelbattle.Main -C out .

FROM eclipse-temurin:21-jre
WORKDIR /app
COPY --from=build /app/pixel-battle.jar .
ENV DATA_DIR=/app/data
EXPOSE 8080
CMD ["java", "-XX:MaxRAMPercentage=70", "-jar", "pixel-battle.jar"]

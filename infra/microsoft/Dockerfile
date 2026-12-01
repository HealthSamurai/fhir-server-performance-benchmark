# The Microsoft FHIR server image plus one assembly that lets Kestrel's options
# be set from configuration (see kestrel-config/KestrelConfig.cs); the server
# itself is unchanged.
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY kestrel-config/ .
RUN dotnet build -c Release -o /out

FROM mcr.microsoft.com/healthcareapis/r4-fhir-server:latest
COPY --from=build /out/KestrelConfig.dll /kestrel-config/KestrelConfig.dll
ENV DOTNET_STARTUP_HOOKS=/kestrel-config/KestrelConfig.dll \
    ASPNETCORE_HOSTINGSTARTUPASSEMBLIES=KestrelConfig

// Binds Kestrel's options (Limits etc.) from the "Kestrel" configuration
// section, so they can be set with environment variables such as
// Kestrel__Limits__MaxRequestBodySize. The Microsoft FHIR server doesn't do
// that itself and has no setting of its own for them, so it is stuck with
// Kestrel's 30 MB request body limit, which rejects the largest import bundles.
//
// It plugs in through two standard .NET extension points, set in the Dockerfile:
//   DOTNET_STARTUP_HOOKS               loads this assembly before the server's Main
//   ASPNETCORE_HOSTINGSTARTUPASSEMBLIES runs its IHostingStartup at host build
using System.Runtime.Loader;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;

[assembly: HostingStartup(typeof(KestrelConfig.HostingStartup))]

// The startup hook only makes this assembly resolvable by name: ASP.NET Core
// loads hosting startup assemblies by name, and this one is not in the app's
// dependency list.
internal class StartupHook
{
    public static void Initialize()
    {
        var self = typeof(StartupHook).Assembly;
        AssemblyLoadContext.Default.Resolving += (_, name) =>
            name.Name == self.GetName().Name ? self : null;
    }
}

namespace KestrelConfig
{
    public class HostingStartup : IHostingStartup
    {
        public void Configure(IWebHostBuilder builder) =>
            builder.ConfigureServices((context, services) =>
                services.Configure<KestrelServerOptions>(context.Configuration.GetSection("Kestrel")));
    }
}

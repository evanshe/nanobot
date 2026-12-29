from __future__ import annotations

import json
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal

import typer
from loguru import logger
from rich.console import Console

from nanobot.config.runtime_owner import python_tool_requirements
from nanobot.config.schema import Config
from nanobot.gateway import (
    GatewayAlreadyRunningError,
    GatewayInstance,
    GatewayRuntime,
    GatewayStartOptions,
    GatewayStatus,
)
from nanobot.gateway.service import (
    GatewayServiceInstaller,
    GatewayServiceOptions,
    GatewayServiceResult,
    ServiceManagerKind,
)
from nanobot.utils.log_config import add_console_log_sink
from nanobot.webui.build import BuildMode

RuntimeConfigLoader = Callable[[str | None, str | None], Config]
GatewayRunner = Callable[..., None]
GatewayConfigValidator = Callable[[Config], str | None]
GatewayRuntimeFactory = Callable[..., Any]
GatewayServiceFactory = Callable[[], Any]
WebUIBundlePreparer = Callable[[Config, BuildMode], None]


def _resolved_config_selector(config: str | None) -> Path:
    if config:
        return Path(config).expanduser().resolve(strict=False)
    from nanobot.config.loader import get_config_path

    return get_config_path().resolve(strict=False)


def create_gateway_app(
    *,
    console: Console,
    log_handler_id: int,
    load_runtime_config: RuntimeConfigLoader,
    run_gateway: GatewayRunner,
    validate_startup_config: GatewayConfigValidator | None = None,
    runtime_factory: GatewayRuntimeFactory | None = None,
    service_factory: GatewayServiceFactory | None = None,
    prepare_webui_bundle: WebUIBundlePreparer | None = None,
) -> typer.Typer:
    gateway_app = typer.Typer(
        help="Start and manage the nanobot gateway.",
        invoke_without_command=True,
        no_args_is_help=False,
    )

    @gateway_app.command("cutover")
    def cutover(  # pyright: ignore[reportUnusedFunction]
        action: Literal["inspect", "begin", "resume", "rollback", "reverify"] = typer.Argument(...),
        profile_home: Path = typer.Option(..., "--profile-home", help="Dedicated, canonical profile home"),
        target: Literal["python", "typescript"] | None = typer.Option(None, "--target"),
        operator_port: int | None = typer.Option(None, "--operator-port", min=1, max=65535),
        park: bool = typer.Option(False, "--park", help="Resume with the verified candidate still parked"),
    ) -> None:
        """Inspect or transfer the exclusive runtime owner of a private profile."""
        from nanobot.runtime_cutover import (
            begin_cutover,
            inspect_cutover,
            resume_cutover,
            reverify_cutover,
            rollback_cutover,
        )

        if action == "begin" and (target is None or operator_port is None):
            raise typer.BadParameter("Begin requires --target and --operator-port")
        if action != "begin" and (target is not None or operator_port is not None):
            raise typer.BadParameter("Only begin accepts --target and --operator-port")
        if park and action != "resume":
            raise typer.BadParameter("--park is available with resume")
        try:
            if action == "begin" and target is not None and operator_port is not None:
                result = begin_cutover(profile_home, target, operator_port)
            elif action == "resume":
                result = resume_cutover(profile_home, park=park)
            elif action == "rollback":
                result = rollback_cutover(profile_home)
            elif action == "reverify":
                result = reverify_cutover(profile_home)
            else:
                result = inspect_cutover(profile_home)
        except (ValueError, OSError) as exc:
            typer.echo(str(exc), err=True)
            raise typer.Exit(1) from exc
        typer.echo(json.dumps(result))

    def configure_logging(verbose: bool) -> None:
        if not verbose:
            return
        logger.remove(log_handler_id)
        add_console_log_sink(sys.stderr, level="DEBUG")

    def instance_for_selectors(
        *,
        workspace: str | None = None,
        config: str | None = None,
    ) -> GatewayInstance:
        return GatewayInstance.resolve(
            config_path=_resolved_config_selector(config),
            workspace=workspace,
        )

    def runtime_for_instance(*, workspace: str | None = None, config: str | None = None):
        if runtime_factory is not None:
            return runtime_factory(workspace=workspace, config=config)
        instance = instance_for_selectors(workspace=workspace, config=config)
        return GatewayRuntime(paths=instance.paths)

    def pilot_selection(profile: Path, config: str | None, workspace: str | None):
        if config is not None or workspace is not None:
            raise typer.BadParameter("--pilot-profile cannot be combined with --config or --workspace")
        from nanobot.cli.typescript_gateway import TypeScriptProfile

        return TypeScriptProfile.open(profile)

    def service_installer():
        return service_factory() if service_factory is not None else GatewayServiceInstaller()

    def interactive_build_mode() -> BuildMode:
        # `nanobot gateway` is often launched by tests, supervisors, or service managers.
        # The higher-level `nanobot webui` command owns interactive first-run guidance.
        return "warn"

    def start_options(
        *,
        port: int | None,
        verbose: bool,
        workspace: str | None,
        config: str | None,
        loaded_config: Config | None = None,
    ) -> GatewayStartOptions:
        cfg = loaded_config or load_runtime_config(config, workspace)
        return instance_for_selectors(
            workspace=workspace,
            config=config,
        ).start_options(
            port=port if port is not None else cfg.gateway.port,
            verbose=verbose,
        )

    def print_status(status: GatewayStatus) -> None:
        console.print(f"Running: {'yes' if status.running else 'no'}")
        console.print(f"Reason: {status.reason}")
        if status.pid is not None:
            console.print(f"PID: {status.pid}")
        if status.port is not None:
            console.print(f"Port: {status.port}")
        if status.started_at is not None:
            console.print(f"Started At: {status.started_at}")
        if status.running:
            console.print(f"Launch Mode: {status.launch_mode}")
            console.print(f"Lifetime: {status.lifetime}")
            console.print(f"Clients: {status.clients}")
        console.print(f"State: {status.state_path}")
        console.print(f"Logs: {status.log_path}")

    def print_service_result(result: GatewayServiceResult) -> None:
        console.print(f"Manager: {result.manager}")
        if result.path is not None:
            console.print(f"Path: {result.path}")
        if result.commands:
            console.print("Commands:")
            for command in result.commands:
                console.print("  " + " ".join(command))
        if result.content is not None:
            console.print()
            console.print(result.content)

    # Typer consumes these callbacks through decorator registration.
    @gateway_app.callback(invoke_without_command=True)
    def gateway(  # pyright: ignore[reportUnusedFunction]
        ctx: typer.Context,
        port: int | None = typer.Option(None, "--port", "-p", help="Gateway port"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
        verbose: bool = typer.Option(False, "--verbose", "-v", help="Verbose output"),
        config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
        foreground: bool = typer.Option(False, "--foreground", help="Run in the foreground"),
        background: bool = typer.Option(False, "--background", help="Start as a background process"),
        runtime_choice: str | None = typer.Option(None, "--runtime", help="Gateway runtime: python (default) or explicit private typescript pilot"),
        pilot_profile: Path | None = typer.Option(None, "--pilot-profile", help="Canonical private pilot.json for TypeScript"),
    ) -> None:
        """Start the nanobot gateway."""
        if runtime_choice not in {None, "python", "typescript"}:
            ctx.fail("--runtime must be python or typescript")
        if runtime_choice == "typescript":
            if ctx.invoked_subcommand is not None or pilot_profile is None:
                ctx.fail("TypeScript requires an explicit --pilot-profile")
            if foreground and background:
                ctx.fail("--foreground and --background cannot be used together")
            from nanobot.cli.typescript_gateway import run_packaged_gateway
            from nanobot.cli.typescript_package import TypeScriptPackage
            from nanobot.cli.typescript_pilot import is_legacy_pilot_installation, run_private_pilot

            if is_legacy_pilot_installation():
                if background or config is not None or workspace is not None:
                    ctx.fail("The legacy private pilot supports foreground without Python profile selectors")
                run_private_pilot(pilot_profile, port=port)
                return
            profile = pilot_selection(pilot_profile, config, workspace)
            options = profile.options(port, verbose=verbose)
            if background:
                profile.check_python_tools()
                TypeScriptPackage.installed()
                result = GatewayRuntime(paths=profile.instance.paths).start_background(options)
                print_status(result.status)
                if not result.ok and result.message != "gateway_already_running":
                    raise typer.Exit(1)
                return
            status_code = run_packaged_gateway(profile, options)
            if status_code:
                raise typer.Exit(status_code)
            return
        if pilot_profile is not None:
            ctx.fail("--pilot-profile requires --runtime typescript")
        if ctx.invoked_subcommand is not None:
            if config is not None or workspace is not None:
                ctx.fail(
                    "--config and --workspace must follow a management subcommand that "
                    "supports them. See "
                    f"'nanobot gateway {ctx.invoked_subcommand} --help'."
                )
            return
        if runtime_choice is None:
            from nanobot.config.loader import get_config_path

            selected = Path(config).expanduser() if config is not None else get_config_path()
            if python_tool_requirements(selected):
                ctx.fail(
                    "This gateway depends on nanobot.tools. Select --runtime python explicitly. "
                    "For an existing service, regenerate its unit with nanobot gateway install-service "
                    "using the original instance selectors."
                )
        if foreground and background:
            console.print("[red]Error: --foreground and --background cannot be used together.[/red]")
            raise typer.Exit(1)
        if background:
            cfg = load_runtime_config(config, workspace)
            if validate_startup_config is not None:
                validate_startup_config(cfg)
            if prepare_webui_bundle is not None:
                prepare_webui_bundle(cfg, interactive_build_mode())
            runtime = runtime_for_instance(workspace=workspace, config=config)
            result = runtime.start_background(
                start_options(
                    port=port,
                    verbose=verbose,
                    workspace=workspace,
                    config=config,
                    loaded_config=cfg,
                )
            )
            if (
                result.message == "gateway_already_running"
                and result.status.launch_mode == "foreground"
            ):
                console.print(
                    "[yellow]Gateway is already running in the foreground; "
                    "it cannot be detached in place.[/yellow]"
                )
                console.print(
                    "[dim]Stop it with its service manager if supervised, or use "
                    "`nanobot gateway stop`; then run `nanobot gateway --background`.[/dim]"
                )
                print_status(result.status)
                raise typer.Exit(1)
            if (
                result.message == "gateway_already_running"
                and result.status.launch_mode == "unknown"
                and result.status.lifetime == "explicit"
            ):
                console.print(
                    "[yellow]Gateway is already running, but this older process did "
                    "not record whether it is attached or detached.[/yellow]"
                )
                console.print(
                    "[dim]Stop it first, then rerun `nanobot gateway --background` "
                    "to establish an unambiguous lifecycle.[/dim]"
                )
                print_status(result.status)
                raise typer.Exit(1)
            if result.ok:
                console.print("[green]Gateway started in the background.[/green]")
                print_status(runtime.status())
                return
            if result.message == "gateway_already_running":
                if result.promoted:
                    console.print(
                        "[green]Existing on-demand gateway promoted to persistent "
                        "background mode.[/green]"
                    )
                    console.print(
                        "[dim]It will keep running after all local clients exit; "
                        "use `nanobot gateway stop` to stop it.[/dim]"
                    )
                else:
                    console.print(
                        "[yellow]Gateway is already running in persistent "
                        "background mode.[/yellow]"
                    )
                print_status(runtime.status())
                return
            console.print(f"[yellow]Gateway was not started: {result.message}[/yellow]")
            print_status(result.status)
            raise typer.Exit(1)

        configure_logging(verbose)
        cfg = load_runtime_config(config, workspace)
        instance = instance_for_selectors(workspace=workspace, config=config)
        unconfigured_provider_error = None
        if validate_startup_config is not None:
            unconfigured_provider_error = validate_startup_config(cfg)
        try:
            run_gateway(
                cfg,
                port=port,
                verbose=verbose,
                webui_bundle_mode=interactive_build_mode(),
                unconfigured_provider_error=unconfigured_provider_error,
                gateway_instance=instance,
            )
        except GatewayAlreadyRunningError as exc:
            console.print("[yellow]Gateway is already running.[/yellow]")
            print_status(exc.status)
            raise typer.Exit(1) from None

    @gateway_app.command("status")
    def gateway_status(  # pyright: ignore[reportUnusedFunction]
        workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
        config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
        pilot_profile: Path | None = typer.Option(None, "--pilot-profile", help="Canonical copied TypeScript profile"),
    ) -> None:
        """Show the background gateway status."""
        profile = pilot_selection(pilot_profile, config, workspace) if pilot_profile is not None else None
        selected_runtime = GatewayRuntime(paths=profile.instance.paths) if profile else runtime_for_instance(workspace=workspace, config=config)
        print_status(selected_runtime.status())

    @gateway_app.command("logs")
    def gateway_logs(  # pyright: ignore[reportUnusedFunction]
        tail: int = typer.Option(200, "--tail", help="Number of recent lines to show"),
        follow: bool = typer.Option(True, "--follow/--no-follow", help="Follow new log output"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
        config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
        pilot_profile: Path | None = typer.Option(None, "--pilot-profile", help="Canonical copied TypeScript profile"),
    ) -> None:
        """Show background gateway logs."""
        profile = pilot_selection(pilot_profile, config, workspace) if pilot_profile is not None else None
        selected_runtime = GatewayRuntime(paths=profile.instance.paths) if profile else runtime_for_instance(workspace=workspace, config=config)
        runtime = selected_runtime
        if follow:
            raise typer.Exit(runtime.follow_logs(tail=tail))
        lines = runtime.read_log_tail(tail=tail)
        if not lines:
            console.print("[dim]No gateway log output available yet.[/dim]")
            return
        for line in lines:
            console.print(line)

    @gateway_app.command("stop")
    def gateway_stop(  # pyright: ignore[reportUnusedFunction]
        timeout: int = typer.Option(20, "--timeout", help="Stop timeout in seconds"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
        config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
        pilot_profile: Path | None = typer.Option(None, "--pilot-profile", help="Canonical copied TypeScript profile"),
    ) -> None:
        """Stop the background gateway."""
        profile = pilot_selection(pilot_profile, config, workspace) if pilot_profile is not None else None
        selected_runtime = GatewayRuntime(paths=profile.instance.paths) if profile else runtime_for_instance(workspace=workspace, config=config)
        runtime = selected_runtime
        result = runtime.stop(timeout_s=timeout)
        if result.ok:
            console.print("[green]Gateway stopped.[/green]")
        else:
            console.print(f"[yellow]Gateway was not stopped: {result.message}[/yellow]")
        print_status(result.status)
        if not result.ok and result.message != "gateway_not_running":
            raise typer.Exit(1)

    @gateway_app.command("restart")
    def gateway_restart(  # pyright: ignore[reportUnusedFunction]
        port: int | None = typer.Option(None, "--port", "-p", help="Gateway port"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
        verbose: bool = typer.Option(False, "--verbose", "-v", help="Verbose output"),
        config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
        timeout: int = typer.Option(20, "--timeout", help="Restart timeout in seconds"),
        pilot_profile: Path | None = typer.Option(None, "--pilot-profile", help="Canonical copied TypeScript profile"),
    ) -> None:
        """Restart the background gateway."""
        if pilot_profile is not None:
            from nanobot.cli.typescript_package import TypeScriptPackage

            profile = pilot_selection(pilot_profile, config, workspace)
            profile.check_python_tools()
            TypeScriptPackage.installed()
            runtime = GatewayRuntime(paths=profile.instance.paths)
            options = profile.options(port if port is not None else runtime.status().port, verbose=verbose)
        else:
            cfg = load_runtime_config(config, workspace)
            if validate_startup_config is not None:
                validate_startup_config(cfg)
            if prepare_webui_bundle is not None:
                prepare_webui_bundle(cfg, interactive_build_mode())
            runtime = runtime_for_instance(workspace=workspace, config=config)
            options = start_options(port=port, verbose=verbose, workspace=workspace, config=config, loaded_config=cfg)
        result = runtime.restart(options, timeout_s=timeout)
        if result.ok:
            console.print("[green]Gateway restarted in the background.[/green]")
            print_status(result.status)
            return
        if result.message == "gateway_not_running":
            console.print("[yellow]Gateway is not running; there is nothing to restart.[/yellow]")
            console.print(
                "[dim]Start a persistent gateway with `nanobot gateway --background`.[/dim]"
            )
            print_status(result.status)
            raise typer.Exit(1)
        if result.message == "gateway_foreground_restart_required":
            console.print(
                "[yellow]Gateway is running in the foreground and cannot "
                "be restarted as a background process.[/yellow]"
            )
            console.print(
                "[dim]Restart it with its service manager if supervised, or stop it "
                "and run `nanobot gateway --background`.[/dim]"
            )
            print_status(result.status)
            raise typer.Exit(1)
        console.print(f"[red]Gateway restart failed: {result.message}[/red]")
        print_status(result.status)
        raise typer.Exit(1)

    @gateway_app.command("install-service")
    def gateway_install_service(  # pyright: ignore[reportUnusedFunction]
        port: int | None = typer.Option(None, "--port", "-p", help="Gateway port"),
        workspace: str | None = typer.Option(None, "--workspace", "-w", help="Workspace directory"),
        verbose: bool = typer.Option(False, "--verbose", "-v", help="Verbose output"),
        config: str | None = typer.Option(None, "--config", "-c", help="Path to config file"),
        name: str = typer.Option("nanobot-gateway", "--name", help="Service name"),
        manager: ServiceManagerKind = typer.Option("auto", "--manager", help="auto, systemd, or launchd"),
        enable: bool = typer.Option(True, "--enable/--no-enable", help="Enable the service after writing it"),
        start_now: bool = typer.Option(True, "--start/--no-start", help="Start the service after writing it"),
        dry_run: bool = typer.Option(False, "--dry-run", help="Print generated service without installing"),
        pilot_profile: Path | None = typer.Option(None, "--pilot-profile", help="Canonical copied TypeScript profile"),
    ) -> None:
        """Install a systemd user service or macOS LaunchAgent for the gateway."""
        if pilot_profile is not None:
            from nanobot.cli.typescript_package import TypeScriptPackage

            profile = pilot_selection(pilot_profile, config, workspace)
            profile.check_python_tools()
            TypeScriptPackage.installed()
            selected_start = profile.options(port, verbose=verbose)
        else:
            selected_start = start_options(port=port, verbose=verbose, workspace=workspace, config=config)
        options = GatewayServiceOptions(
            start=selected_start,
            name=name,
            manager=manager,
            enable=enable,
            start_now=start_now,
        )
        try:
            result = service_installer().install(options, dry_run=dry_run)
        except subprocess.CalledProcessError as exc:
            console.print(f"[red]Service install failed while running: {' '.join(exc.cmd)}[/red]")
            raise typer.Exit(exc.returncode or 1) from exc
        except OSError as exc:
            console.print(f"[red]Service install failed: {exc}[/red]")
            raise typer.Exit(1) from exc
        if result.ok:
            console.print("[green]Gateway service installed.[/green]" if not dry_run else "[green]Gateway service dry run.[/green]")
            print_service_result(result)
            return
        console.print(f"[red]Gateway service was not installed: {result.message}[/red]")
        print_service_result(result)
        raise typer.Exit(1)

    @gateway_app.command("uninstall-service")
    def gateway_uninstall_service(  # pyright: ignore[reportUnusedFunction]
        name: str = typer.Option("nanobot-gateway", "--name", help="Service name"),
        manager: ServiceManagerKind = typer.Option("auto", "--manager", help="auto, systemd, or launchd"),
        dry_run: bool = typer.Option(False, "--dry-run", help="Print actions without uninstalling"),
    ) -> None:
        """Uninstall the system gateway service."""
        try:
            result = service_installer().uninstall(name=name, manager=manager, dry_run=dry_run)
        except subprocess.CalledProcessError as exc:
            console.print(f"[red]Service uninstall failed while running: {' '.join(exc.cmd)}[/red]")
            raise typer.Exit(exc.returncode or 1) from exc
        except OSError as exc:
            console.print(f"[red]Service uninstall failed: {exc}[/red]")
            raise typer.Exit(1) from exc
        if result.ok:
            console.print("[green]Gateway service uninstalled.[/green]" if not dry_run else "[green]Gateway service uninstall dry run.[/green]")
            print_service_result(result)
            return
        console.print(f"[red]Gateway service was not uninstalled: {result.message}[/red]")
        print_service_result(result)
        raise typer.Exit(1)

    return gateway_app

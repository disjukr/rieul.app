pub mod agent;
pub mod apps;
pub mod agent_runtime;
pub mod cert;
pub mod command;
pub mod file_reader;
pub mod server;
pub mod state_db;
pub mod terminal;

mod daemon_images;
mod db_schema;
mod shell_integration;

pub mod maintenance;

pub mod updates;

pub mod desktop;

pub mod desktop_ipc;

// Opt-in cluster management; keys and membership require explicit RPC actions.
pub mod cluster;

mod desktop_flow;
pub mod desktop_paintover;
mod desktop_rate;
pub mod desktop_worker;
